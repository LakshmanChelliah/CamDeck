import { MAX_GUESTS, MIN_HOLD_MS } from './policy.js';

export function createSwitcher({
  now = Date.now,
  minHoldMs = MIN_HOLD_MS,
  maxGuests = MAX_GUESTS,
} = {}) {
  const peers = new Set();
  let programPeerId = null;
  let warmPeerId = null;
  let lastCutAt = 0;

  function snapshot() {
    const holdRemainingMs = lastCutAt ? Math.max(0, minHoldMs - (now() - lastCutAt)) : 0;
    return { programPeerId, warmPeerId, minHoldMs, holdRemainingMs, peerIds: [...peers] };
  }

  function firstOther(than) {
    for (const id of peers) {
      if (id !== than) return id;
    }
    return null;
  }

  return {
    snapshot,
    addPeer(id) {
      if (peers.has(id)) return snapshot();
      if (peers.size >= maxGuests) {
        const error = new Error('room full');
        error.code = 'room-full';
        throw error;
      }
      peers.add(id);
      if (!programPeerId) programPeerId = id;
      else if (!warmPeerId) warmPeerId = id;
      return snapshot();
    },
    removePeer(id) {
      if (!peers.delete(id)) return snapshot();
      if (programPeerId === id) {
        programPeerId = warmPeerId && peers.has(warmPeerId) ? warmPeerId : firstOther(null);
        warmPeerId = programPeerId ? firstOther(programPeerId) : null;
      } else if (warmPeerId === id) {
        warmPeerId = firstOther(programPeerId);
      }
      if (warmPeerId && warmPeerId === programPeerId) warmPeerId = firstOther(programPeerId);
      return snapshot();
    },
    arm(peerId) {
      if (!peers.has(peerId)) return { error: 'unknown-peer' };
      if (peerId === programPeerId) return { error: 'already-program' };
      const releasedPeerId = warmPeerId && warmPeerId !== peerId ? warmPeerId : null;
      warmPeerId = peerId;
      return { ...snapshot(), releasedPeerId };
    },
    cut(peerId) {
      const target = peerId || warmPeerId;
      if (!target) return { error: 'nothing-armed' };
      if (!peers.has(target)) return { error: 'unknown-peer' };
      if (target === programPeerId) return { error: 'already-program' };
      if (target !== warmPeerId) return { error: 'not-armed' };
      const retryAfterMs = lastCutAt ? minHoldMs - (now() - lastCutAt) : 0;
      if (retryAfterMs > 0) return { error: 'min-hold', retryAfterMs };
      const previousPeerId = programPeerId;
      programPeerId = target;
      warmPeerId = previousPeerId && peers.has(previousPeerId) ? previousPeerId : firstOther(programPeerId);
      if (warmPeerId === programPeerId) warmPeerId = firstOther(programPeerId);
      lastCutAt = now();
      return { ...snapshot(), previousPeerId };
    },
  };
}
