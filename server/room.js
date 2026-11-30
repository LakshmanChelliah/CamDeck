import crypto from 'node:crypto';
import { createEgress } from './egress.js';
import { listenInfos } from './config.js';
import { createDirector } from './director.js';
import { incomingBitrateCap, MAX_GUESTS, PREROLL_MS, uplinkFor } from './policy.js';
import { primaryMime } from './sdp.js';
import { createSwitcher } from './switcher.js';

const ROOM_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function roomCode() {
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (const byte of bytes) out += ROOM_ALPHABET[byte % ROOM_ALPHABET.length];
  return out;
}

function cleanName(name) {
  const trimmed = String(name || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 24);
  return trimmed || 'Camera';
}

function keysMatch(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function send(peer, message) {
  if (!peer.ws || peer.ws.readyState !== 1) return;
  peer.ws.send(JSON.stringify(message));
}

const SOURCES = { audio: 'audio', preview: 'video', program: 'video' };

export async function createRoom({ worker, config }) {
  const router = await worker.createRouter({ mediaCodecs: config.mediaCodecs });
  const switcher = createSwitcher();
  const director = createDirector({ prerollMs: PREROLL_MS });
  const peers = new Map();
  const producers = new Map();
  let closed = false;
  let levelObserver = null;
  let levelsUnavailable = false;
  let trackedWarmId = null;
  let warmSince = 0;
  let warmPinned = false;
  let autoDirty = false;
  let autoRunning = false;
  const id = roomCode();
  const hostKey = crypto.randomBytes(18).toString('base64url');

  const egress = createEgress({
    router,
    url: config.egressUrl,
    getProducer: (producerId) => producers.get(producerId) || null,
  });

  function hosts() {
    return [...peers.values()].filter((peer) => peer.role === 'host');
  }

  function emitHosts(message) {
    for (const host of hosts()) send(host, message);
  }

  function publicSwitcher(extra = {}) {
    const { peerIds, ...view } = switcher.snapshot();
    const pacing = director.snapshot();
    return {
      ...view,
      ...extra,
      peerCount: peerIds.length,
      presetId: pacing.presetId,
      presetLabel: pacing.label,
      phase: pacing.phase,
      everCut: pacing.everCut,
      minHoldMs: pacing.minHoldMs,
      holdRemainingMs: pacing.holdRemainingMs,
      cooldownMs: pacing.cooldownMs,
      cooldownRemainingMs: pacing.cooldownRemainingMs,
      hysteresisDb: pacing.hysteresisDb,
    };
  }

  function currentPlan() {
    const { programPeerId } = switcher.snapshot();
    let videoProducerId = null;
    let videoCodec = null;
    const audioProducerIds = [];
    for (const producer of producers.values()) {
      if (producer.closed) continue;
      const source = producer.appData.source;
      if (source === 'audio') audioProducerIds.push(producer.id);
      if (source === 'program' && producer.appData.peerId === programPeerId) {
        videoProducerId = producer.id;
        videoCodec = primaryMime(producer);
      }
    }
    audioProducerIds.sort();
    return { videoProducerId, videoCodec, audioProducerIds };
  }

  async function setCap(peer, uplink) {
    peer.bitrateCap = incomingBitrateCap(uplink);
    if (!peer.sendTransport || peer.sendTransport.closed) return;
    try {
      await peer.sendTransport.setMaxIncomingBitrate(peer.bitrateCap);
    } catch {
      // REMB is applied once the browser is sending. The producer pause is the hard stop.
    }
  }

  function closeHostProgramConsumers(peerId) {
    for (const host of hosts()) {
      for (const [consumerId, consumer] of host.consumers) {
        if (consumer.appData.source !== 'program' || consumer.appData.peerId !== peerId) continue;
        host.consumers.delete(consumerId);
        if (!consumer.closed) consumer.close();
      }
    }
  }

  function followMachineWarm(id) {
    const next = id || null;
    if (next === trackedWarmId) return;
    trackedWarmId = next;
    warmSince = next ? Date.now() : 0;
    warmPinned = false;
  }

  async function applyHotStateBody() {
    if (closed) return;
    followMachineWarm(switcher.snapshot().warmPeerId);
    const view = switcher.snapshot();
    const recordAll = egress.status().phase === 'recording' && egress.status().allCameras;
    for (const peer of peers.values()) {
      if (peer.role !== 'guest') continue;
      const uplink = uplinkFor(peer.id, view);
      const program = peer.producerBySource.get('program');
      const keepPicture = uplink.program || recordAll;
      if (program && !program.closed) {
        if (keepPicture) await program.resume();
        else await program.pause();
      }
      if (!uplink.program) closeHostProgramConsumers(peer.id);
      await setCap(peer, keepPicture ? { program: true } : uplink);
      send(peer, { event: 'uplink', ...uplink, recording: recordAll });
    }
    emitHosts({ event: 'switcher', ...publicSwitcher() });
    await egress.sync(currentPlan());
    await egress.syncCameras(cameraPlan());
  }

  // Joins, cuts, and publishes can overlap on the event loop. Apply one at a time
  // so two ffmpeg processes are never started for the same room.
  let chain = Promise.resolve();
  function enqueue(task) {
    const run = chain.then(task, task);
    chain = run.then(() => {}, () => {});
    return run;
  }
  function applyHotState() {
    return enqueue(() => applyHotStateBody()).catch((error) => {
      console.warn('[camdeck] hot state', error.message || error);
    });
  }

  function onVolumes(volumes) {
    if (closed) return;
    const sample = new Map();
    for (const entry of volumes || []) {
      const peerId = entry.producer?.appData?.peerId;
      const volume = Number(entry.volume);
      if (!peerId || !Number.isFinite(volume)) continue;
      const previous = sample.get(peerId);
      if (previous === undefined || volume > previous) sample.set(peerId, volume);
    }
    director.replaceLevels(sample);
    scheduleAuto();
  }

  function onSilence() {
    if (closed) return;
    director.replaceLevels(new Map());
    scheduleAuto();
  }

  async function watchAudio(producer) {
    if (levelsUnavailable || closed) return;
    try {
      if (!levelObserver) {
        levelObserver = await router.createAudioLevelObserver({
          maxEntries: MAX_GUESTS,
          threshold: -80,
          interval: 200,
        });
        levelObserver.on('volumes', onVolumes);
        levelObserver.on('silence', onSilence);
      }
      await levelObserver.addProducer({ producerId: producer.id });
    } catch (error) {
      levelsUnavailable = true;
      console.warn('[camdeck] audio levels unavailable', error.message || error);
    }
  }

  async function unwatchAudio(producerId) {
    if (!levelObserver) return;
    try {
      await levelObserver.removeProducer({ producerId });
    } catch {
      // The producer is already gone.
    }
  }

  async function performCut(targetId, { manual }) {
    const view = switcher.snapshot();
    const target = targetId || view.warmPeerId;
    if (!manual) {
      const gate = director.gate({
        manual: false,
        peerId: target,
        programPeerId: view.programPeerId,
        peerIds: view.peerIds,
      });
      if (!gate.ok) {
        return { ...publicSwitcher(), error: gate.error, retryAfterMs: gate.retryAfterMs };
      }
    }
    const result = switcher.cut(target);
    if (result.error) return { ...publicSwitcher(), ...result };
    director.noteCut();
    // Picture only. The mic mix and the file egress keep the same audio producers.
    try {
      await applyHotStateBody();
    } catch (error) {
      console.warn('[camdeck] hot state', error.message || error);
    }
    console.log('[camdeck] cut', manual ? 'manual' : 'auto');
    return publicSwitcher();
  }

  async function runAutoBody() {
    if (closed) return;
    const view = switcher.snapshot();
    if ((view.warmPeerId || null) !== trackedWarmId) followMachineWarm(view.warmPeerId);
    const decision = director.decide({
      programPeerId: view.programPeerId,
      warmPeerId: view.warmPeerId,
      warmSince,
      warmPinned,
      peerIds: view.peerIds,
    });
    if (decision.action === 'arm' && decision.peerId) {
      const armed = switcher.arm(decision.peerId);
      if (armed.error) return;
      try {
        await applyHotStateBody();
      } catch (error) {
        console.warn('[camdeck] hot state', error.message || error);
      }
      return;
    }
    if (decision.action === 'cut' && decision.peerId) {
      await performCut(decision.peerId, { manual: false });
    }
  }

  function noteMotion(peer, score) {
    if (peer.role !== 'guest') return { ok: false };
    director.noteMotion(peer.id, score);
    scheduleAuto();
    return { ok: true };
  }

  function scheduleAuto() {
    autoDirty = true;
    if (autoRunning || closed) return;
    autoRunning = true;
    void enqueue(async () => {
      try {
        while (autoDirty && !closed) {
          autoDirty = false;
          await runAutoBody();
        }
      } catch (error) {
        console.warn('[camdeck] auto', error.message || error);
      } finally {
        autoRunning = false;
        if (autoDirty && !closed) scheduleAuto();
      }
    });
  }

  function describeProducer(producer) {
    return {
      id: producer.id,
      source: producer.appData.source,
      kind: producer.kind,
      paused: producer.paused,
      codec: primaryMime(producer),
    };
  }

  function guestSummary(peer) {
    return {
      id: peer.id,
      name: peer.name,
      bitrateCap: peer.bitrateCap,
      role: uplinkFor(peer.id, switcher.snapshot()).role,
      producers: [...peer.producerBySource.values()].filter((producer) => !producer.closed).map(describeProducer),
    };
  }

  async function removePeer(peerId) {
    if (closed) return;
    const peer = peers.get(peerId);
    if (!peer) return;
    peers.delete(peerId);
    if (peer.role === 'guest') {
      switcher.removePeer(peerId);
      director.forgetPeer(peerId);
    }
    for (const producer of peer.producerBySource.values()) {
      if (producer.appData.source === 'audio') await unwatchAudio(producer.id);
      producers.delete(producer.id);
      if (!producer.closed) producer.close();
      emitHosts({
        event: 'producerClosed',
        producerId: producer.id,
        peerId: peer.id,
        source: producer.appData.source,
      });
    }
    try { peer.sendTransport?.close(); } catch { /* closing */ }
    try { peer.recvTransport?.close(); } catch { /* closing */ }
    emitHosts({ event: 'peerLeft', peerId: peer.id });
    await applyHotState();
  }

  async function join({ ws, role, hostKey: presentedKey, name }) {
    if (closed) throw new Error('room closed');
    if (role !== 'host' && role !== 'guest') throw new Error('bad role');
    if (role === 'host' && !keysMatch(presentedKey, hostKey)) throw new Error('bad host key');

    if (role === 'host') {
      for (const existing of hosts()) {
        if (existing.ws !== ws) await removePeer(existing.id);
      }
    }

    const peer = {
      id: crypto.randomUUID(),
      role,
      name: role === 'host' ? 'Host' : cleanName(name),
      ws,
      bitrateCap: incomingBitrateCap({ program: false }),
      sendTransport: null,
      recvTransport: null,
      transports: new Map(),
      producerBySource: new Map(),
      consumers: new Map(),
    };
    peers.set(peer.id, peer);
    if (role === 'guest') {
      try {
        switcher.addPeer(peer.id);
      } catch (error) {
        peers.delete(peer.id);
        throw error;
      }
    }

    const uplink = role === 'guest' ? uplinkFor(peer.id, switcher.snapshot()) : null;
    if (role === 'guest') {
      peer.bitrateCap = incomingBitrateCap(uplink);
      emitHosts({ event: 'peerJoined', peerId: peer.id, name: peer.name });
      await applyHotState();
    }

    const payload = {
      peerId: peer.id,
      role,
      roomId: id,
      rtpCapabilities: router.rtpCapabilities,
    };
    if (role === 'guest') payload.uplink = uplink;
    if (role === 'host') {
      payload.switcher = publicSwitcher();
      payload.recording = { phase: egress.status().phase };
      payload.peers = [...peers.values()].filter((item) => item.role === 'guest').map((item) => ({
        id: item.id,
        name: item.name,
      }));
      payload.producers = [...producers.values()].filter((producer) => !producer.closed).map((producer) => ({
        producerId: producer.id,
        peerId: producer.appData.peerId,
        kind: producer.kind,
        source: producer.appData.source,
        paused: producer.paused,
      }));
    }
    return { peer, payload };
  }

  async function createTransport(peer, direction) {
    if (direction !== 'send' && direction !== 'recv') throw new Error('bad direction');
    if (direction === 'recv' && peer.role !== 'host') throw new Error('guests do not subscribe');
    if (direction === 'send' && peer.role !== 'guest') throw new Error('the host does not publish');
    if (direction === 'send' && peer.sendTransport) throw new Error('send transport already exists');
    if (direction === 'recv' && peer.recvTransport) throw new Error('recv transport already exists');

    const transport = await router.createWebRtcTransport({
      listenInfos: listenInfos(config.announcedIp, config.rtcPortRange),
      initialAvailableOutgoingBitrate: 2_000_000,
      appData: { direction, peerId: peer.id },
    });
    peer.transports.set(transport.id, transport);
    if (direction === 'send') {
      peer.sendTransport = transport;
      await setCap(peer, uplinkFor(peer.id, switcher.snapshot()));
    } else {
      peer.recvTransport = transport;
    }
    transport.on('icestatechange', (state) => {
      if (state === 'failed' || state === 'connected') {
        console.log('[camdeck] ice', peer.role, direction, state);
      }
    });
    return {
      id: transport.id,
      iceParameters: transport.iceParameters,
      iceCandidates: transport.iceCandidates,
      dtlsParameters: transport.dtlsParameters,
    };
  }

  async function connectTransport(peer, transportId, dtlsParameters) {
    const transport = peer.transports.get(transportId);
    if (!transport) throw new Error('unknown transport');
    await transport.connect({ dtlsParameters });
    return { connected: true };
  }

  async function produce(peer, { transportId, kind, rtpParameters, source }) {
    if (peer.role !== 'guest') throw new Error('only a guest publishes');
    if (SOURCES[source] !== kind) throw new Error('bad source');
    if (peer.producerBySource.has(source)) throw new Error('duplicate source');
    const transport = peer.transports.get(transportId);
    if (!transport || transport.appData.direction !== 'send') throw new Error('unknown send transport');
    const producer = await transport.produce({
      kind,
      rtpParameters,
      appData: { source, peerId: peer.id },
    });
    peer.producerBySource.set(source, producer);
    producers.set(producer.id, producer);
    if (source === 'audio') await watchAudio(producer);
    const uplink = uplinkFor(peer.id, switcher.snapshot());
    if (source === 'program' && !uplink.program) await producer.pause();
    emitHosts({
      event: 'producer',
      producerId: producer.id,
      peerId: peer.id,
      kind,
      source,
      paused: producer.paused,
    });
    await applyHotState();
    return { id: producer.id, paused: producer.paused };
  }

  async function setProducerPaused(peer, producerId, paused) {
    const producer = producers.get(producerId);
    if (!producer || producer.appData.peerId !== peer.id) throw new Error('unknown producer');
    if (producer.appData.source === 'program' && !paused) {
      const uplink = uplinkFor(peer.id, switcher.snapshot());
      if (!uplink.program) {
        await producer.pause();
        return { paused: true };
      }
    }
    if (paused) await producer.pause();
    else await producer.resume();
    return { paused: producer.paused };
  }

  async function consume(peer, { producerId, rtpCapabilities }) {
    if (peer.role !== 'host') throw new Error('only the host subscribes');
    if (!peer.recvTransport) throw new Error('recv transport missing');
    const producer = producers.get(producerId);
    if (!producer || producer.closed) throw new Error('unknown producer');
    const source = producer.appData.source;
    if (source === 'program') {
      const uplink = uplinkFor(producer.appData.peerId, switcher.snapshot());
      if (!uplink.program) throw new Error('program feed is cold');
    }
    if (!router.canConsume({ producerId, rtpCapabilities })) throw new Error('cannot consume');
    const consumer = await peer.recvTransport.consume({
      producerId,
      rtpCapabilities,
      paused: true,
      appData: { source, peerId: producer.appData.peerId },
    });
    peer.consumers.set(consumer.id, consumer);
    consumer.on('producerclose', () => {
      peer.consumers.delete(consumer.id);
    });
    return {
      id: consumer.id,
      producerId,
      kind: consumer.kind,
      rtpParameters: consumer.rtpParameters,
      source,
      peerId: producer.appData.peerId,
    };
  }

  async function resumeConsumer(peer, consumerId) {
    const consumer = peer.consumers.get(consumerId);
    if (!consumer) throw new Error('unknown consumer');
    await consumer.resume();
    if (consumer.kind === 'video') {
      try { await consumer.requestKeyFrame(); } catch { /* producer may be between keyframes */ }
    }
    return { resumed: true };
  }

  function closeConsumer(peer, consumerId) {
    const consumer = peer.consumers.get(consumerId);
    if (!consumer) return { closed: true };
    peer.consumers.delete(consumerId);
    if (!consumer.closed) consumer.close();
    return { closed: true };
  }

  async function arm(peer, targetId) {
    if (peer.role !== 'host') throw new Error('only the host can arm');
    return enqueue(async () => {
      const result = switcher.arm(targetId);
      if (result.error) return result;
      trackedWarmId = targetId;
      warmSince = Date.now();
      warmPinned = true;
      try {
        await applyHotStateBody();
      } catch (error) {
        console.warn('[camdeck] hot state', error.message || error);
      }
      return publicSwitcher({ releasedPeerId: result.releasedPeerId });
    });
  }

  async function cut(peer, targetId) {
    if (peer.role !== 'host') throw new Error('only the host can cut');
    return enqueue(() => performCut(targetId, { manual: true }));
  }

  function setPreset(peer, presetId) {
    if (peer.role !== 'host') throw new Error('only the host can set the preset');
    return enqueue(() => {
      const applied = director.setPreset(presetId);
      if (!applied) return { error: 'unknown-preset' };
      emitHosts({ event: 'switcher', ...publicSwitcher() });
      return publicSwitcher();
    });
  }

  function recordingView() {
    const status = egress.status();
    return {
      phase: status.phase,
      allCameras: Boolean(status.allCameras),
      programPath: status.programPath || null,
      clockPath: status.clockPath || null,
      t0: status.t0 || null,
    };
  }

  function publishRecording() {
    const view = recordingView();
    emitHosts({ event: 'recording', ...view });
    return view;
  }

  function cameraPlan() {
    const list = [];
    for (const peer of peers.values()) {
      if (peer.role !== 'guest') continue;
      const program = peer.producerBySource.get('program');
      const audio = peer.producerBySource.get('audio');
      if (!program || program.closed || !audio || audio.closed) continue;
      list.push({
        peerId: peer.id,
        name: peer.name,
        programProducerId: program.id,
        audioProducerId: audio.id,
      });
    }
    return list;
  }

  function record(peer) {
    if (peer.role !== 'host') throw new Error('only the host records');
    return enqueue(async () => {
      await egress.begin();
      await applyHotStateBody();
      return publishRecording();
    });
  }

  function stopRecord(peer) {
    if (peer.role !== 'host') throw new Error('only the host records');
    return enqueue(async () => {
      await egress.end();
      return publishRecording();
    });
  }

  function setAllCameras(peer, enabled) {
    if (peer.role !== 'host') throw new Error('only the host records');
    return enqueue(async () => {
      await egress.setAllCameras(Boolean(enabled));
      await applyHotStateBody();
      return publishRecording();
    });
  }

  function dump() {
    const view = publicSwitcher();
    return {
      roomId: id,
      programPeerId: view.programPeerId,
      warmPeerId: view.warmPeerId,
      presetId: view.presetId,
      phase: view.phase,
      holdRemainingMs: view.holdRemainingMs,
      cooldownRemainingMs: view.cooldownRemainingMs,
      guests: [...peers.values()].filter((peer) => peer.role === 'guest').map(guestSummary),
      egress: egress.status(),
    };
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const peer of peers.values()) send(peer, { event: 'roomClosed' });
    for (const peer of peers.values()) {
      try { peer.sendTransport?.close(); } catch { /* closing */ }
      try { peer.recvTransport?.close(); } catch { /* closing */ }
    }
    peers.clear();
    producers.clear();
    try { levelObserver?.close(); } catch { /* closing */ }
    levelObserver = null;
    await egress.stop();
    router.close();
  }

  return {
    id,
    hostKey,
    get closed() { return closed; },
    join,
    getPeer(peerId) {
      const found = peers.get(peerId);
      if (!found) throw new Error('not joined');
      return found;
    },
    createTransport,
    connectTransport,
    produce,
    setProducerPaused,
    consume,
    resumeConsumer,
    closeConsumer,
    arm,
    cut,
    setPreset,
    record,
    stopRecord,
    setAllCameras,
    noteMotion,
    removePeer,
    dump,
    close,
  };
}
