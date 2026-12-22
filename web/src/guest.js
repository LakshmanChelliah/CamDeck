import { Device } from 'mediasoup-client';
import { captureCamera, lowRatePreview, mediaError } from './camera.js';
import { createMotionSender } from '../../server/motion.js';
import { connectSignal } from './signal.js';

const signal = connectSignal();
const form = document.querySelector('#join-form');
const codeField = document.querySelector('#code-field');
const codeInput = document.querySelector('#code');
const nameInput = document.querySelector('#name');
const startButton = document.querySelector('#start');
const selfVideo = document.querySelector('#self');
const tally = document.querySelector('#tally');
const controls = document.querySelector('#controls');
const flipButton = document.querySelector('#flip');
const leaveButton = document.querySelector('#leave');
const status = document.querySelector('#status');

const pathCode = location.pathname.startsWith('/g/')
  ? decodeURIComponent(location.pathname.slice(3).split('/')[0] || '')
  : '';
if (pathCode) codeField.hidden = true;
else codeField.hidden = false;

const savedName = sessionStorage.getItem('camdeck-name');
if (savedName) nameInput.value = savedName;

let policy = null;
let roomId = pathCode.toLowerCase();
let facing = 'environment';
let uplink = { preview: true, program: false, role: 'preview' };
let cameraStream = null;
let preview = null;
let sendTransport = null;
let chosenCodec = null;
let previewProducer = null;
let programProducer = null;
let joinedRoom = false;
let leaving = false;
const sendMotion = createMotionSender((score) => {
  signal.request('motion', { score }).catch(() => {});
});

function setStatus(text) {
  status.textContent = text || '';
}

function renderTally() {
  const label = uplink.role === 'program' ? 'On air' : uplink.role === 'warm' ? 'Next' : 'Preview';
  tally.textContent = label;
  document.body.dataset.role = uplink.role;
}

function syncProgramEncoder() {
  if (!programProducer) return;
  const hot = uplink.program || uplink.recording;
  if (hot) {
    programProducer.resume();
    signal.request('resumeProducer', { producerId: programProducer.id }).catch(() => {});
  } else {
    programProducer.pause();
    signal.request('pauseProducer', { producerId: programProducer.id }).catch(() => {});
  }
}

function chooseCodec(device) {
  const codecs = device.rtpCapabilities.codecs.filter((codec) => codec.kind === 'video');
  return codecs.find((codec) => codec.mimeType.toLowerCase() === 'video/h264')
    || codecs.find((codec) => codec.mimeType.toLowerCase() === 'video/vp8');
}

async function produceVideo(source, track, limits) {
  const base = {
    track,
    codec: chosenCodec,
    stopTracks: true,
    disableTrackOnPause: true,
    // Leave the sender negotiated. A pause that rewrites SDP stalls Chrome when
    // several cameras are already sending. Disabling the track stops the frames.
    zeroRtpOnPause: false,
    appData: { source },
  };
  try {
    return await sendTransport.produce({
      ...base,
      encodings: [{ maxBitrate: limits.maxBitrate, maxFramerate: limits.frameRate }],
      codecOptions: { videoGoogleStartBitrate: Math.max(50, Math.round(limits.maxBitrate / 1000)) },
    });
  } catch (error) {
    console.warn('Producing without explicit encodings', error);
    return sendTransport.produce(base);
  }
}

async function keepAwake() {
  try { await navigator.wakeLock?.request('screen'); } catch { /* the tab can still sleep */ }
}

async function publish(stream) {
  const welcome = await signal.welcome;
  policy = welcome.policy;
  const joined = await signal.request('join', { roomId, role: 'guest', name: nameInput.value });
  uplink = joined.uplink;
  renderTally();
  joinedRoom = true;
  const device = new Device();
  await device.load({ routerRtpCapabilities: joined.rtpCapabilities });
  chosenCodec = chooseCodec(device);
  const params = await signal.request('createTransport', { direction: 'send' });
  sendTransport = device.createSendTransport(params);
  sendTransport.on('connect', ({ dtlsParameters }, callback, errback) => {
    signal.request('connectTransport', { transportId: sendTransport.id, dtlsParameters })
      .then(() => callback())
      .catch(errback);
  });
  sendTransport.on('produce', ({ kind, rtpParameters, appData }, callback, errback) => {
    signal.request('produce', {
      transportId: sendTransport.id,
      kind,
      rtpParameters,
      source: appData.source,
    }).then(({ id }) => callback({ id })).catch(errback);
  });
  sendTransport.on('connectionstatechange', (state) => {
    if (state === 'failed') {
      setStatus('Media connection failed. The computer running CamDeck must be reachable on UDP 40000–40099.');
    }
    if (state === 'connected') setStatus('');
  });

  const audioTrack = stream.getAudioTracks()[0];
  if (!audioTrack) throw new Error('A microphone is required so the mix stays up across cuts.');
  await sendTransport.produce({
    track: audioTrack,
    appData: { source: 'audio' },
  });

  preview = lowRatePreview(selfVideo, policy.preview, sendMotion);
  previewProducer = await produceVideo('preview', preview.track, policy.preview);
  // The preview canvas reads the original track. Pause must disable a clone,
  // or the cold camera's grid tile goes black along with the 720p encode.
  const programTrack = stream.getVideoTracks()[0].clone();
  programProducer = await produceVideo('program', programTrack, policy.program);
  syncProgramEncoder();
  await keepAwake();
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!pathCode) {
    roomId = codeInput.value.trim().toLowerCase();
    if (!roomId) {
      setStatus('Enter the room code.');
      return;
    }
    sessionStorage.setItem('camdeck-name', nameInput.value.trim());
    location.assign(`/g/${roomId}`);
    return;
  }
  startButton.disabled = true;
  setStatus('Opening the camera…');
  try {
    const hello = await signal.welcome;
    policy = hello.policy;
    sessionStorage.setItem('camdeck-name', nameInput.value.trim());
    cameraStream = await captureCamera({ facingMode: facing, program: policy.program, audio: true });
    selfVideo.srcObject = cameraStream;
    selfVideo.muted = true;
    await selfVideo.play();
    await publish(cameraStream);
    form.hidden = true;
    controls.hidden = false;
    renderTally();
    setStatus('Keep this page open. Full quality turns on only when you are live or next.');
  } catch (error) {
    for (const track of cameraStream?.getTracks() || []) track.stop();
    preview?.stop();
    cameraStream = null;
    if (joinedRoom) {
      signal.close();
      setStatus(`${mediaError(error)} Refresh to try again.`);
      return;
    }
    setStatus(mediaError(error));
    startButton.disabled = false;
  }
});

flipButton.addEventListener('click', async () => {
  if (!policy || !programProducer) return;
  flipButton.disabled = true;
  const nextFacing = facing === 'environment' ? 'user' : 'environment';
  try {
    const next = await captureCamera({ facingMode: nextFacing, program: policy.program, audio: false });
    const videoTrack = next.getVideoTracks()[0];
    const programTrack = videoTrack.clone();
    const audioTrack = cameraStream.getAudioTracks()[0];
    selfVideo.srcObject = new MediaStream([videoTrack, audioTrack].filter(Boolean));
    await selfVideo.play();
    const previousPreview = preview;
    preview = lowRatePreview(selfVideo, policy.preview, sendMotion);
    await previewProducer.replaceTrack({ track: preview.track });
    await programProducer.replaceTrack({ track: programTrack });
    previousPreview?.stop();
    for (const track of cameraStream.getVideoTracks()) track.stop();
    cameraStream = selfVideo.srcObject;
    facing = nextFacing;
    syncProgramEncoder();
  } catch (error) {
    setStatus(mediaError(error));
  } finally {
    flipButton.disabled = false;
  }
});

leaveButton.addEventListener('click', () => {
  leaving = true;
  preview?.stop();
  for (const track of cameraStream?.getTracks() || []) track.stop();
  signal.close();
  controls.hidden = true;
  tally.textContent = 'Left';
  document.body.dataset.role = 'preview';
  setStatus('You left the room.');
});

signal.on((msg) => {
  if (msg.event === 'uplink') {
    uplink = msg;
    renderTally();
    syncProgramEncoder();
  } else if (msg.event === 'roomClosed' && !leaving) {
    setStatus('The room ended.');
    tally.textContent = 'Ended';
  } else if (msg.event === 'socketClosed' && !leaving && programProducer) {
    setStatus('Disconnected. Rejoin from the QR code.');
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && programProducer) void keepAwake();
});

if (!window.isSecureContext) setStatus('Open the https:// link. The camera needs a secure page.');
document.documentElement.dataset.camdeck = 'guest';
