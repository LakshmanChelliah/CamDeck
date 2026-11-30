import { frameDiffScore } from '../../server/motion.js';

export function mediaError(error) {
  if (!window.isSecureContext) return 'Open the https:// link. The camera needs a secure page.';
  if (error?.name === 'NotAllowedError') return 'Camera or microphone permission was blocked.';
  if (error?.name === 'NotFoundError') return 'No camera was found on this phone.';
  return error?.message || 'Could not open the camera.';
}

export async function captureCamera({ facingMode, program, audio = true }) {
  const constraints = {
    video: {
      facingMode,
      width: { ideal: program.width },
      height: { ideal: program.height },
      frameRate: { ideal: program.frameRate, max: 30 },
    },
  };
  if (audio) {
    constraints.audio = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
  }
  return navigator.mediaDevices.getUserMedia(constraints);
}

// A second, already-small track. The phone encodes this continuously.
// The full camera track is a different producer and is paused unless this phone is live or next.
export function lowRatePreview(video, preview, onMotion) {
  const canvas = document.createElement('canvas');
  canvas.width = preview.width;
  canvas.height = preview.height;
  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: Boolean(onMotion) });
  const intervalMs = Math.round(1000 / preview.frameRate);
  const stride = 8;
  let previous = null;
  const timer = setInterval(() => {
    if (video.readyState < 2) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    if (!onMotion) return;
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const lumas = [];
    for (let y = 0; y < canvas.height; y += stride) {
      const row = y * canvas.width;
      for (let x = 0; x < canvas.width; x += stride) {
        const i = (row + x) * 4;
        lumas.push((data[i] * 0.299) + (data[i + 1] * 0.587) + (data[i + 2] * 0.114));
      }
    }
    const score = frameDiffScore(lumas, previous);
    const hadPrevious = previous !== null;
    previous = lumas;
    if (hadPrevious) onMotion(score);
  }, intervalMs);
  const [track] = canvas.captureStream(preview.frameRate).getVideoTracks();
  return {
    track,
    stop() {
      clearInterval(timer);
      track.stop();
    },
  };
}
