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
export function lowRatePreview(video, preview) {
  const canvas = document.createElement('canvas');
  canvas.width = preview.width;
  canvas.height = preview.height;
  const ctx = canvas.getContext('2d', { alpha: false });
  const intervalMs = Math.round(1000 / preview.frameRate);
  const timer = setInterval(() => {
    if (video.readyState >= 2) ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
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
