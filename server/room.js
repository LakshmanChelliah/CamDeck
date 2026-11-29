import crypto from 'node:crypto';
import { createEgress } from './egress.js';
import { listenInfos } from './config.js';
import { incomingBitrateCap, uplinkFor } from './policy.js';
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
  const peers = new Map();
  const producers = new Map();
  let closed = false;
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
    return { ...view, ...extra, peerCount: peerIds.length };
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

  async function applyHotStateBody() {
    if (closed) return;
    const view = switcher.snapshot();
    for (const peer of peers.values()) {
      if (peer.role !== 'guest') continue;
      const uplink = uplinkFor(peer.id, view);
      const program = peer.producerBySource.get('program');
      if (program && !program.closed) {
        if (uplink.program) await program.resume();
        else await program.pause();
      }
      if (!uplink.program) closeHostProgramConsumers(peer.id);
      await setCap(peer, uplink);
      send(peer, { event: 'uplink', ...uplink });
    }
    emitHosts({ event: 'switcher', ...publicSwitcher() });
    await egress.sync(currentPlan());
  }

  // Joins, cuts, and publishes can overlap on the event loop. Apply one at a time
  // so two ffmpeg processes are never started for the same room.
  let hotChain = Promise.resolve();
  function applyHotState() {
    hotChain = hotChain.then(() => applyHotStateBody()).catch((error) => {
      console.warn('[camdeck] hot state', error.message || error);
    });
    return hotChain;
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
    if (peer.role === 'guest') switcher.removePeer(peerId);
    for (const producer of peer.producerBySource.values()) {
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
    const result = switcher.arm(targetId);
    if (result.error) return result;
    await applyHotState();
    return publicSwitcher({ releasedPeerId: result.releasedPeerId });
  }

  async function cut(peer, targetId) {
    if (peer.role !== 'host') throw new Error('only the host can cut');
    const result = switcher.cut(targetId);
    if (result.error) return result;
    await applyHotState();
    return publicSwitcher();
  }

  function dump() {
    const view = publicSwitcher();
    return {
      roomId: id,
      programPeerId: view.programPeerId,
      warmPeerId: view.warmPeerId,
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
    removePeer,
    dump,
    close,
  };
}
