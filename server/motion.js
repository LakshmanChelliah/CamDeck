// Mean absolute luma change between two coarse samples of the low preview.
// 0 is a still frame. 100 is a full-scale change. This is not a model.

export const MOTION_FLOOR = 8;

export function frameDiffScore(current, previous) {
  if (!previous || current.length === 0 || previous.length !== current.length) return 0;
  let diff = 0;
  for (let i = 0; i < current.length; i += 1) diff += Math.abs(current[i] - previous[i]);
  return Math.max(0, Math.min(100, Math.round(diff / current.length)));
}

export function createMotionSender(send, minIntervalMs = 250) {
  let last = 0;
  return (score) => {
    const now = Date.now();
    if (now - last < minIntervalMs) return;
    last = now;
    send(score);
  };
}
