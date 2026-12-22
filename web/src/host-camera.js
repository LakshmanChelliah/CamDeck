import { Device } from 'mediasoup-client';
import { captureCamera, lowRatePreview } from './camera.js';
import { createMotionSender } from '../../server/motion.js';
import { connectSignal } from './signal.js';

function chooseCodec(device) {
  const codecs = device.rtpCapabilities.codecs.filter((codec) => codec.kind === 'video');
  return codecs.find((codec) => codec.mimeType.toLowerCase() === 'video/h264')
    || codecs.find((codec) => codec.mimeType.toLowerCase() === 'video/vp8');
}

// Publishes this phone on its own guest connection. The director and the file
// see an ordinary camera. Closing the socket unpublishes it.
export function createHostCamera() {
  let generation = 0;
  let signal = null;
  let stream = null;
  let preview = null;
  let video = null;
  let sendTransport = null;
  let programProducer = null;
  let peerId = null;
  let active = false;
  let uplink = { program: false };

  function syncProgram() {
    if (!programProducer || !signal) return;
    const hot = uplink.program || uplink.recording;
    if (hot) programProducer.resume();
    else programProducer.pause();
    const action = hot ? 'resumeProducer' : 'pauseProducer';
    signal.request(action, { producerId: programProducer.id }).catch(() => {});
  }

  async function produceVideo(source, track, limits, codec) {
    const base = {
      track,
      codec,
      stopTracks: true,
      disableTrackOnPause: true,
      zeroRtpOnPause: false,
      appData: { source },
    };
    try {
      return await sendTransport.produce({
        ...base,
        encodings: [{ maxBitrate: limits.maxBitrate, maxFramerate: limits.frameRate }],
        codecOptions: { videoGoogleStartBitrate: Math.max(50, Math.round(limits.maxBitrate / 1000)) },
      });
    } catch {
      return sendTransport.produce(base);
    }
  }

  function stop() {
    generation += 1;
    active = false;
    preview?.stop();
    preview = null;
    for (const track of stream?.getTracks() || []) track.stop();
    stream = null;
    video?.remove();
    video = null;
    try { sendTransport?.close(); } catch { /* already closed */ }
    sendTransport = null;
    programProducer = null;
    try { signal?.close(); } catch { /* already closed */ }
    signal = null;
    peerId = null;
  }

  async function start({ roomId, policy, onPeer }) {
    const token = generation;
    try {
      signal = connectSignal();
      const mine = signal;
      mine.on((msg) => {
        if (msg.event !== 'uplink' || signal !== mine) return;
        uplink = msg;
        syncProgram();
      });
      stream = await captureCamera({ facingMode: 'user', program: policy.program, audio: true });
      if (token !== generation) {
        for (const track of stream.getTracks()) track.stop();
        stream = null;
        return null;
      }
      video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      video.dataset.localCamera = 'host';
      document.querySelector('#mix')?.appendChild(video);
      await video.play();
      const joined = await mine.request('join', { roomId, role: 'guest', name: 'Host' });
      if (token !== generation) return null;
      peerId = joined.peerId;
      uplink = joined.uplink;
      onPeer?.(peerId);
      const device = new Device();
      await device.load({ routerRtpCapabilities: joined.rtpCapabilities });
      if (token !== generation) return null;
      const codec = chooseCodec(device);
      const params = await mine.request('createTransport', { direction: 'send' });
      if (token !== generation) return null;
      sendTransport = device.createSendTransport(params);
      sendTransport.on('connect', ({ dtlsParameters }, callback, errback) => {
        mine.request('connectTransport', { transportId: sendTransport.id, dtlsParameters })
          .then(() => callback())
          .catch(errback);
      });
      sendTransport.on('produce', ({ kind, rtpParameters, appData }, callback, errback) => {
        mine.request('produce', {
          transportId: sendTransport.id,
          kind,
          rtpParameters,
          source: appData.source,
        }).then(({ id }) => callback({ id })).catch(errback);
      });
      const audioTrack = stream.getAudioTracks()[0];
      if (!audioTrack) throw new Error('A microphone is required so the mix stays up across cuts.');
      await sendTransport.produce({ track: audioTrack, appData: { source: 'audio' } });
      const sendMotion = createMotionSender((score) => {
        mine.request('motion', { score }).catch(() => {});
      });
      preview = lowRatePreview(video, policy.preview, sendMotion);
      await produceVideo('preview', preview.track, policy.preview, codec);
      const programTrack = stream.getVideoTracks()[0].clone();
      programProducer = await produceVideo('program', programTrack, policy.program, codec);
      if (token !== generation) return null;
      syncProgram();
      active = true;
      return peerId;
    } catch (error) {
      if (token === generation) stop();
      throw error;
    }
  }

  return {
    start,
    stop,
    get peerId() { return peerId; },
    get running() { return active; },
  };
}
