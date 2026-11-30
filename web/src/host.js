import { Device } from 'mediasoup-client';
import { mediaError } from './camera.js';
import { createHostCamera } from './host-camera.js';
import { connectSignal } from './signal.js';

const signal = connectSignal();
const storageKey = 'camdeck-host';

const stageEmpty = document.querySelector('#stage-empty');
const stage = document.querySelector('#stage');
const createButton = document.querySelector('#create');
const guestCount = document.querySelector('#guest-count');
const inviteButton = document.querySelector('#invite-open');
const programName = document.querySelector('#program-name');
const tallyLamp = document.querySelector('#tally-lamp');
const monitors = document.querySelector('#monitors');
const cutButton = document.querySelector('#cut');
const grid = document.querySelector('#grid');
const emptyGrid = document.querySelector('#empty-grid');
const invite = document.querySelector('#invite');
const qr = document.querySelector('#qr');
const roomCode = document.querySelector('#room-code');
const joinUrl = document.querySelector('#join-url');
const copyButton = document.querySelector('#copy');
const closeInvite = document.querySelector('#close-invite');
const newRoom = document.querySelector('#new-room');
const soundButton = document.querySelector('#sound');
const status = document.querySelector('#status');
const mix = document.querySelector('#mix');
const pacingLine = document.querySelector('#pacing');
const presetButtons = [...document.querySelectorAll('[data-preset]')];
const hostCameraButton = document.querySelector('#host-camera');
const recordButton = document.querySelector('#record');
const recordState = document.querySelector('#record-state');
const allCamerasButton = document.querySelector('#all-cameras');

const names = new Map();
const tiles = new Map();
const known = new Map();
const consumers = new Map();
const pending = new Set();
const audioEls = new Map();
const slots = new Map();
const queue = [];

let device = null;
let recvTransport = null;
let recvPromise = null;
let switcher = {
  programPeerId: null,
  warmPeerId: null,
  presetId: 'podcast',
  phase: 'idle',
  everCut: false,
  minHoldMs: 6000,
  holdRemainingMs: 0,
  cooldownMs: 3000,
  cooldownRemainingMs: 0,
};
let holdUntil = 0;
let cooldownUntil = 0;
let prerollMs = 400;
let inviteInfo = null;
let replacing = false;
let joined = false;
let soundOn = false;
let selfCameraId = null;
let hostCamera = null;
let recordingPhase = 'prep';
let saveAllCameras = false;

function syncPacing() {
  const now = Date.now();
  if (switcher.phase === 'hold') {
    holdUntil = now + (switcher.holdRemainingMs || 0);
    cooldownUntil = holdUntil + (switcher.cooldownMs || 0);
  } else if (switcher.phase === 'cooldown') {
    holdUntil = 0;
    cooldownUntil = now + (switcher.cooldownRemainingMs || 0);
  } else {
    holdUntil = 0;
    cooldownUntil = 0;
  }
  renderPacing();
}

function renderPacing() {
  const now = Date.now();
  let text = 'Tap a camera to cut';
  if (holdUntil > now) text = `Hold · ${Math.ceil((holdUntil - now) / 1000)}s`;
  else if (cooldownUntil > now) text = `Cooldown · ${Math.ceil((cooldownUntil - now) / 1000)}s`;
  else if (switcher.everCut || switcher.phase === 'ready') text = 'Ready';
  if (pacingLine) pacingLine.textContent = text;
  for (const button of presetButtons) {
    button.setAttribute('aria-pressed', button.dataset.preset === (switcher.presetId || 'podcast') ? 'true' : 'false');
  }
}

function setStatus(text) {
  status.textContent = text || '';
}

function roleOf(peerId) {
  if (peerId && peerId === switcher.programPeerId) return 'program';
  if (peerId && peerId === switcher.warmPeerId) return 'warm';
  return 'preview';
}

function isHot(peerId) {
  return roleOf(peerId) !== 'preview';
}

function storedCreds() {
  try { return JSON.parse(sessionStorage.getItem(storageKey) || 'null'); } catch { return null; }
}

function saveCreds(creds) {
  sessionStorage.setItem(storageKey, JSON.stringify({ roomId: creds.roomId, hostKey: creds.hostKey }));
}

function resetMedia() {
  stopHostCamera();
  try { recvTransport?.close(); } catch { /* already closed */ }
  device = null;
  recvTransport = null;
  recvPromise = null;
  for (const entry of consumers.values()) {
    try { entry.consumer.close(); } catch { /* already closed */ }
  }
  consumers.clear();
  pending.clear();
  known.clear();
  for (const tile of tiles.values()) tile.remove();
  tiles.clear();
  for (const audio of audioEls.values()) audio.remove();
  audioEls.clear();
  for (const slot of slots.values()) slot.remove();
  slots.clear();
  names.clear();
  joined = false;
}

function showEmpty() {
  stageEmpty.hidden = false;
  stage.hidden = true;
  inviteButton.hidden = true;
  guestCount.textContent = 'No room';
}

function showDirector() {
  stageEmpty.hidden = true;
  stage.hidden = false;
  inviteButton.hidden = false;
}

function openInvite() {
  if (!inviteInfo || invite.open) return;
  qr.src = inviteInfo.qrDataUrl;
  qr.alt = `QR code for room ${inviteInfo.roomId}`;
  roomCode.textContent = inviteInfo.roomId;
  joinUrl.value = inviteInfo.joinUrl;
  invite.showModal();
}

async function ensureRecv() {
  if (recvTransport) return recvTransport;
  if (recvPromise) return recvPromise;
  recvPromise = (async () => {
    const params = await signal.request('createTransport', { direction: 'recv' });
    const transport = device.createRecvTransport(params);
    transport.on('connect', ({ dtlsParameters }, callback, errback) => {
      signal.request('connectTransport', { transportId: transport.id, dtlsParameters })
        .then(() => callback())
        .catch(errback);
    });
    transport.on('connectionstatechange', (state) => {
      if (state === 'failed') {
        setStatus('Media connection failed. On a phone, set ANNOUNCED_IP to this computer’s LAN address and open UDP 40000–40099.');
      }
    });
    recvTransport = transport;
    return transport;
  })();
  try {
    return await recvPromise;
  } catch (error) {
    recvPromise = null;
    throw error;
  }
}

async function attachAudio(peerId, stream) {
  let audio = audioEls.get(peerId);
  if (!audio) {
    audio = document.createElement('audio');
    audio.autoplay = true;
    audio.dataset.peerId = peerId;
    mix.appendChild(audio);
    audioEls.set(peerId, audio);
  }
  audio.srcObject = stream;
  if (soundOn) {
    try { await audio.play(); } catch { soundButton.hidden = false; }
  } else {
    try {
      await audio.play();
      soundOn = true;
    } catch {
      soundButton.hidden = false;
    }
  }
}

function ensureTile(peerId, name) {
  names.set(peerId, name);
  let button = tiles.get(peerId);
  if (button) return button;
  button = document.createElement('button');
  button.type = 'button';
  button.className = 'tile';
  button.dataset.peerId = peerId;
  const video = document.createElement('video');
  video.autoplay = true;
  video.muted = true;
  video.playsInline = true;
  const caption = document.createElement('span');
  caption.className = 'tile-caption';
  const who = document.createElement('span');
  who.className = 'tile-name';
  const state = document.createElement('span');
  state.className = 'tile-state';
  caption.append(who, state);
  button.append(video, caption);
  button.addEventListener('click', () => {
    const role = roleOf(peerId);
    if (role === 'program') return;
    if (role === 'warm') void cut(peerId);
    else void arm(peerId);
  });
  grid.appendChild(button);
  tiles.set(peerId, button);
  return button;
}

function attachPreview(peerId, stream) {
  const button = ensureTile(peerId, names.get(peerId) || 'Camera');
  const video = button.querySelector('video');
  video.srcObject = stream;
  video.play().catch(() => {});
}

function attachProgram(peerId, stream) {
  let slot = slots.get(peerId);
  if (!slot) {
    slot = document.createElement('div');
    slot.className = 'slot';
    slot.dataset.peerId = peerId;
    const video = document.createElement('video');
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    const flag = document.createElement('span');
    flag.className = 'next-flag';
    flag.textContent = 'Next';
    slot.append(video, flag);
    monitors.appendChild(slot);
    slots.set(peerId, slot);
  }
  const video = slot.querySelector('video');
  if (video.srcObject !== stream) video.srcObject = stream;
  video.play().catch(() => {});
  layoutMonitors();
}

function layoutMonitors() {
  for (const [peerId, slot] of slots) {
    const role = roleOf(peerId);
    slot.classList.toggle('is-program', role === 'program');
    slot.classList.toggle('is-warm', role === 'warm');
    if (role === 'preview') {
      const video = slot.querySelector('video');
      video.srcObject = null;
      slot.remove();
      slots.delete(peerId);
    }
  }
}

function renderTiles() {
  for (const [peerId, button] of tiles) {
    const role = roleOf(peerId);
    button.classList.toggle('is-live', role === 'program');
    button.classList.toggle('is-next', role === 'warm');
    const label = role === 'program' ? 'Live' : role === 'warm' ? 'Next' : 'Preview';
    button.querySelector('.tile-name').textContent = names.get(peerId) || 'Camera';
    button.querySelector('.tile-state').textContent = label;
    button.setAttribute('aria-label', `${names.get(peerId) || 'Camera'}, ${label}`);
  }
  emptyGrid.hidden = tiles.size > 0;
  guestCount.textContent = tiles.size === 1 ? '1 camera' : `${tiles.size} cameras`;
  const liveName = names.get(switcher.programPeerId);
  programName.textContent = liveName || 'No camera';
  tallyLamp.textContent = liveName ? 'On air' : 'Standby';
  tallyLamp.classList.toggle('is-live', Boolean(liveName));
  layoutMonitors();
}

function renderCutButton() {
  const armed = Boolean(switcher.warmPeerId);
  cutButton.disabled = !armed;
  if (!armed) {
    cutButton.textContent = 'Cut';
    renderPacing();
    return;
  }
  const warm = slots.get(switcher.warmPeerId)?.querySelector('video');
  const ready = warm && warm.readyState >= 2 && warm.videoWidth > 0;
  const armedAt = Number(cutButton.dataset.armedAt || 0);
  const warming = !ready && armedAt && Date.now() - armedAt < prerollMs + 2000;
  cutButton.textContent = warming ? 'Warming' : 'Cut';
  renderPacing();
}

async function maybeConsume(info) {
  if (!device) return;
  if (info.source === 'audio' && info.peerId && info.peerId === selfCameraId) return;
  if (info.source === 'program' && !isHot(info.peerId)) return;
  if (consumers.has(info.producerId) || pending.has(info.producerId)) return;
  pending.add(info.producerId);
  try {
    const transport = await ensureRecv();
    const params = await signal.request('consume', {
      producerId: info.producerId,
      rtpCapabilities: device.rtpCapabilities,
    });
    const consumer = await transport.consume({
      id: params.id,
      producerId: params.producerId,
      kind: params.kind,
      rtpParameters: params.rtpParameters,
    });
    consumers.set(info.producerId, { consumer, source: info.source, peerId: info.peerId });
    await signal.request('resumeConsumer', { consumerId: consumer.id });
    const stream = new MediaStream([consumer.track]);
    if (info.source === 'audio') await attachAudio(info.peerId, stream);
    if (info.source === 'preview') attachPreview(info.peerId, stream);
    if (info.source === 'program') attachProgram(info.peerId, stream);
  } catch (error) {
    if (!/cold|not joined|unknown producer/i.test(error.message || '')) setStatus(error.message);
  } finally {
    pending.delete(info.producerId);
  }
}

function dropProgramConsumer(peerId) {
  for (const [producerId, entry] of consumers) {
    if (entry.source !== 'program' || entry.peerId !== peerId) continue;
    try { entry.consumer.close(); } catch { /* already closed */ }
    consumers.delete(producerId);
    signal.request('closeConsumer', { consumerId: entry.consumer.id }).catch(() => {});
  }
}

async function applyEvent(msg) {
  if (msg.event === 'peerJoined') {
    ensureTile(msg.peerId, msg.name);
    renderTiles();
    if (invite.open && tiles.size === 1) invite.close();
  } else if (msg.event === 'peerLeft') {
    if (msg.peerId === selfCameraId) {
      selfCameraId = null;
      if (hostCamera?.running) hostCamera.stop();
      hostCamera = null;
      renderHostCamera();
    }
    dropPeer(msg.peerId);
  } else if (msg.event === 'producer') {
    known.set(msg.producerId, msg);
    if (msg.source !== 'audio') ensureTile(msg.peerId, names.get(msg.peerId) || 'Camera');
    await maybeConsume(msg);
    renderTiles();
  } else if (msg.event === 'producerClosed') {
    known.delete(msg.producerId);
    const entry = consumers.get(msg.producerId);
    if (entry) {
      try { entry.consumer.close(); } catch { /* already closed */ }
      consumers.delete(msg.producerId);
    }
  } else if (msg.event === 'switcher') {
    const previousWarm = switcher.warmPeerId;
    switcher = msg;
    syncPacing();
    if (msg.warmPeerId && msg.warmPeerId !== previousWarm) {
      cutButton.dataset.armedAt = String(Date.now());
    }
    for (const peerId of names.keys()) {
      if (!isHot(peerId)) dropProgramConsumer(peerId);
    }
    for (const info of known.values()) {
      if (info.source === 'program' && isHot(info.peerId)) await maybeConsume(info);
    }
    renderTiles();
    renderCutButton();
  } else if (msg.event === 'recording') {
    recordingPhase = msg.phase || 'prep';
    saveAllCameras = Boolean(msg.allCameras);
    renderRecord();
  } else if (msg.event === 'roomClosed') {
    if (replacing) return;
    recordingPhase = 'prep';
    saveAllCameras = false;
    renderRecord();
    resetMedia();
    sessionStorage.removeItem(storageKey);
    inviteInfo = null;
    showEmpty();
    setStatus('The room ended.');
    if (invite.open) invite.close();
  } else if (msg.event === 'socketClosed' && joined && !replacing) {
    setStatus('Disconnected. Refresh to rejoin.');
  }
}

function dropPeer(peerId) {
  for (const [producerId, info] of known) {
    if (info.peerId !== peerId) continue;
    const entry = consumers.get(producerId);
    if (entry) {
      try { entry.consumer.close(); } catch { /* already closed */ }
      consumers.delete(producerId);
    }
    known.delete(producerId);
  }
  tiles.get(peerId)?.remove();
  tiles.delete(peerId);
  audioEls.get(peerId)?.remove();
  audioEls.delete(peerId);
  const slot = slots.get(peerId);
  if (slot) {
    slot.querySelector('video').srcObject = null;
    slot.remove();
    slots.delete(peerId);
  }
  names.delete(peerId);
  renderTiles();
}

async function flushQueue() {
  while (queue.length) await applyEvent(queue.shift());
}

function onEvent(msg) {
  if (!device && msg.event !== 'roomClosed' && msg.event !== 'socketClosed') {
    queue.push(msg);
    return;
  }
  void applyEvent(msg);
}

async function joinHost(creds) {
  resetMedia();
  queue.length = 0;
  const payload = await signal.request('join', {
    roomId: creds.roomId,
    role: 'host',
    hostKey: creds.hostKey,
  });
  device = new Device();
  await device.load({ routerRtpCapabilities: payload.rtpCapabilities });
  switcher = payload.switcher;
  recordingPhase = payload.recording?.phase || 'prep';
  saveAllCameras = Boolean(payload.recording?.allCameras);
  syncPacing();
  for (const peer of payload.peers) ensureTile(peer.id, peer.name);
  for (const producer of payload.producers) known.set(producer.producerId, producer);
    joined = true;
    showDirector();
    renderTiles();
    await flushQueue();
    for (const producer of payload.producers) await maybeConsume(producer);
    inviteInfo = await signal.request('invite');
    renderTiles();
    renderCutButton();
    renderRecord();
  }

async function createRoom() {
  replacing = true;
  createButton.disabled = true;
  try {
    const created = await signal.request('createRoom');
    saveCreds(created);
    inviteInfo = created;
    await joinHost(created);
    openInvite();
    setStatus('');
  } catch (error) {
    setStatus(error.message);
    showEmpty();
  } finally {
    replacing = false;
    createButton.disabled = false;
  }
}

async function arm(peerId) {
  try {
    const data = await signal.request('arm', { peerId });
    if (data.error) setStatus(data.error === 'already-program' ? '' : data.error);
  } catch (error) {
    setStatus(error.message);
  }
}

async function choosePreset(id) {
  try {
    const data = await signal.request('setPreset', { presetId: id });
    if (data.error) {
      setStatus('Unknown preset');
      return;
    }
    switcher = { ...switcher, ...data };
    syncPacing();
  } catch (error) {
    setStatus(error.message);
  }
}

function renderRecord() {
  const on = recordingPhase === 'recording';
  recordState.textContent = on ? (saveAllCameras ? 'Recording all cameras' : 'Recording') : 'Prep';
  recordState.classList.toggle('is-recording', on);
  recordButton.textContent = on ? 'Stop' : 'Record';
  recordButton.setAttribute('aria-pressed', on ? 'true' : 'false');
  allCamerasButton.textContent = 'All cameras';
  allCamerasButton.setAttribute('aria-pressed', saveAllCameras ? 'true' : 'false');
}

async function toggleRecord() {
  recordButton.disabled = true;
  try {
    const data = await signal.request(recordingPhase === 'recording' ? 'stopRecord' : 'record');
    recordingPhase = data.phase || 'prep';
    renderRecord();
  } catch (error) {
    setStatus(error.message);
  } finally {
    recordButton.disabled = false;
  }
}

async function toggleAllCameras() {
  allCamerasButton.disabled = true;
  try {
    const data = await signal.request('setAllCameras', { enabled: !saveAllCameras });
    saveAllCameras = Boolean(data.allCameras);
    recordingPhase = data.phase || recordingPhase;
    renderRecord();
  } catch (error) {
    setStatus(error.message);
  } finally {
    allCamerasButton.disabled = false;
  }
}

function renderHostCamera() {
  const on = Boolean(hostCamera?.running);
  hostCameraButton.setAttribute('aria-pressed', on ? 'true' : 'false');
  hostCameraButton.textContent = on ? 'Stop this phone' : 'Use this phone';
}

function stopHostCamera() {
  const camera = hostCamera;
  hostCamera = null;
  selfCameraId = null;
  camera?.stop();
  if (hostCameraButton) renderHostCamera();
}

async function toggleHostCamera() {
  if (hostCamera?.running) {
    stopHostCamera();
    return;
  }
  if (!inviteInfo?.roomId) return;
  const camera = createHostCamera();
  hostCamera = camera;
  hostCameraButton.disabled = true;
  try {
    const hello = await signal.welcome;
    const id = await camera.start({
      roomId: inviteInfo.roomId,
      policy: hello.policy,
      onPeer: (peerId) => { selfCameraId = peerId; },
    });
    if (hostCamera !== camera) return;
    if (!id) {
      stopHostCamera();
      return;
    }
    renderHostCamera();
    setStatus('');
  } catch (error) {
    if (hostCamera !== camera) return;
    stopHostCamera();
    setStatus(mediaError(error));
  } finally {
    hostCameraButton.disabled = false;
  }
}

async function cut(peerId) {
  if (!switcher.warmPeerId) return;
  try {
    const data = await signal.request('cut', peerId ? { peerId } : {});
    if (data.phase) {
      switcher = { ...switcher, ...data };
      syncPacing();
    }
    if (data.error === 'min-hold' || data.error === 'cooldown') {
      renderCutButton();
      return;
    }
    if (data.error === 'nothing-armed') setStatus('Tap a preview to arm it, then cut.');
    else if (data.error) setStatus(data.error);
    else setStatus('');
  } catch (error) {
    setStatus(error.message);
  }
}

signal.on(onEvent);
cutButton.addEventListener('click', () => { void cut(); });
hostCameraButton.addEventListener('click', () => { void toggleHostCamera(); });
recordButton.addEventListener('click', () => { void toggleRecord(); });
allCamerasButton.addEventListener('click', () => { void toggleAllCameras(); });
for (const button of presetButtons) {
  button.addEventListener('click', () => { void choosePreset(button.dataset.preset); });
}
createButton.addEventListener('click', () => { soundOn = true; void createRoom(); });
inviteButton.addEventListener('click', openInvite);
closeInvite.addEventListener('click', () => invite.close());
newRoom.addEventListener('click', () => {
  if (!window.confirm('Close this room and open a new one?')) return;
  invite.close();
  void createRoom();
});
copyButton.addEventListener('click', async () => {
  joinUrl.focus();
  joinUrl.select();
  try {
    await navigator.clipboard.writeText(joinUrl.value);
    copyButton.textContent = 'Copied';
  } catch {
    copyButton.textContent = 'Select the link';
  }
  setTimeout(() => { copyButton.textContent = 'Copy link'; }, 1200);
});
soundButton.addEventListener('click', async () => {
  soundOn = true;
  for (const audio of audioEls.values()) {
    try { await audio.play(); } catch { /* still blocked */ }
  }
  soundButton.hidden = true;
});
document.addEventListener('keydown', (event) => {
  if (event.code !== 'Space' || event.target.matches('input, textarea')) return;
  if (stage.hidden || cutButton.disabled) return;
  event.preventDefault();
  void cut();
});
setInterval(renderCutButton, 200);
document.documentElement.dataset.camdeck = 'host';

signal.welcome.then(async (hello) => {
  prerollMs = hello.policy?.prerollMs ?? 400;
  const creds = storedCreds();
  if (!creds) return;
  try {
    await joinHost(creds);
  } catch {
    sessionStorage.removeItem(storageKey);
    showEmpty();
  }
}).catch((error) => setStatus(error.message));
