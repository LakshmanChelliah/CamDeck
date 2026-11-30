// Deterministic pacing. No model, no learned director.
// Loudness is mediasoup's audio-level observer (dBov, higher is louder).
// Motion is the mean absolute change of the low preview, 0–100, measured on the phone.
// Speech above the floor owns the cut. Motion is only the fallback when no mic clears it.
// Presets are constants. Picking one does not cut and does not change who is on program.

import { MOTION_FLOOR } from './motion.js';

export const SILENCE_DB = -127;
export const LEVEL_TTL_MS = 1000;
export { MOTION_FLOOR };

export const PRESETS = Object.freeze({
  podcast: Object.freeze({
    id: 'podcast',
    label: 'Podcast',
    name: 'Podcast/Chill',
    minHoldMs: 6_000,
    cooldownMs: 3_000,
    hysteresisDb: 8,
    minSpeechDb: -45,
    sustainMs: 1_200,
    motionFloor: 8,
    motionLead: 8,
  }),
  hype: Object.freeze({
    id: 'hype',
    label: 'Hype',
    name: 'Hype/Sports',
    minHoldMs: 1_500,
    cooldownMs: 800,
    hysteresisDb: 3,
    minSpeechDb: -50,
    sustainMs: 400,
    motionFloor: 8,
    motionLead: 3,
  }),
  'host-anchor': Object.freeze({
    id: 'host-anchor',
    label: 'Host-anchor',
    name: 'Host-anchor',
    minHoldMs: 4_000,
    cooldownMs: 2_000,
    hysteresisDb: 12,
    minSpeechDb: -42,
    sustainMs: 1_800,
    motionFloor: 8,
    motionLead: 12,
  }),
  game: Object.freeze({
    id: 'game',
    label: 'Game',
    name: 'Game',
    minHoldMs: 1_200,
    cooldownMs: 600,
    hysteresisDb: 3,
    minSpeechDb: -50,
    sustainMs: 400,
    motionFloor: 4,
    motionLead: 2,
  }),
});

export const DEFAULT_PRESET_ID = 'podcast';

export function createDirector({
  now = Date.now,
  preset = DEFAULT_PRESET_ID,
  prerollMs = 400,
} = {}) {
  let active = PRESETS[preset] || PRESETS[DEFAULT_PRESET_ID];
  let everCut = false;
  let lastCutAt = 0;
  let levels = new Map();
  let hasSample = false;
  let sampleAt = 0;
  let audioLeaderId = null;
  let audioLeaderSince = 0;
  let motionLeaderId = null;
  let motionLeaderSince = 0;
  const motion = new Map();

  function phase(t = now()) {
    if (!everCut) return { phase: 'idle', holdRemainingMs: 0, cooldownRemainingMs: 0 };
    const elapsed = Math.max(0, t - lastCutAt);
    const holdRemainingMs = Math.max(0, active.minHoldMs - elapsed);
    if (holdRemainingMs > 0) {
      return { phase: 'hold', holdRemainingMs, cooldownRemainingMs: active.cooldownMs };
    }
    const cooldownRemainingMs = Math.max(0, active.cooldownMs - (elapsed - active.minHoldMs));
    if (cooldownRemainingMs > 0) {
      return { phase: 'cooldown', holdRemainingMs: 0, cooldownRemainingMs };
    }
    return { phase: 'ready', holdRemainingMs: 0, cooldownRemainingMs: 0 };
  }

  function snapshot() {
    const pacing = phase();
    return {
      ...pacing,
      everCut,
      presetId: active.id,
      label: active.label,
      name: active.name,
      minHoldMs: active.minHoldMs,
      cooldownMs: active.cooldownMs,
      hysteresisDb: active.hysteresisDb,
      minSpeechDb: active.minSpeechDb,
      sustainMs: active.sustainMs,
    };
  }

  function fresh(t) {
    return hasSample && (t - sampleAt) <= LEVEL_TTL_MS;
  }

  function clearAudioLeader() {
    audioLeaderId = null;
    audioLeaderSince = 0;
  }

  function clearMotionLeader() {
    motionLeaderId = null;
    motionLeaderSince = 0;
  }

  function aboveFloor(peerIds) {
    for (const id of peerIds) {
      if ((levels.get(id) ?? SILENCE_DB) >= active.minSpeechDb) return true;
    }
    return false;
  }

  function motionScore(id, t) {
    const entry = motion.get(id);
    if (!entry || t - entry.at > LEVEL_TTL_MS) return 0;
    return entry.score;
  }

  function audioLead(programPeerId, peerIds, t) {
    const programDb = levels.get(programPeerId) ?? SILENCE_DB;
    let bestId = null;
    let bestDb = SILENCE_DB;
    for (const id of peerIds) {
      if (id === programPeerId) continue;
      const db = levels.get(id) ?? SILENCE_DB;
      if (db > bestDb) {
        bestDb = db;
        bestId = id;
      }
    }
    const marginDb = bestId ? bestDb - programDb : 0;
    const speaking = Boolean(bestId) && bestDb >= active.minSpeechDb && marginDb >= active.hysteresisDb;
    if (!speaking) clearAudioLeader();
    else if (bestId !== audioLeaderId) {
      audioLeaderId = bestId;
      audioLeaderSince = t;
    }
    const sustained = speaking && (t - audioLeaderSince) >= active.sustainMs;
    return {
      peerId: speaking ? bestId : null,
      marginDb,
      sustained,
      score: bestId ? motionScore(bestId, t) : 0,
    };
  }

  function motionLead(programPeerId, peerIds, t) {
    const programScore = motionScore(programPeerId, t);
    let bestId = null;
    let best = -1;
    for (const id of peerIds) {
      if (id === programPeerId) continue;
      const score = motionScore(id, t);
      if (score > best) {
        best = score;
        bestId = id;
      }
    }
    const marginDb = bestId ? best - programScore : 0;
    const floor = active.motionFloor ?? MOTION_FLOOR;
    const lead = active.motionLead ?? active.hysteresisDb;
    const moving = Boolean(bestId) && best >= floor && marginDb >= lead;
    if (!moving) clearMotionLeader();
    else if (bestId !== motionLeaderId) {
      motionLeaderId = bestId;
      motionLeaderSince = t;
    }
    const sustained = moving && (t - motionLeaderSince) >= active.sustainMs;
    return {
      peerId: moving ? bestId : null,
      marginDb,
      sustained,
      score: moving ? best : 0,
    };
  }

  // Speech owns the decision whenever any mic is over the floor.
  // Motion runs only when that test fails for every mic.
  function choose(programPeerId, peerIds, t) {
    if (!fresh(t)) {
      clearAudioLeader();
      return { fresh: false, reason: 'audio', lead: { peerId: null, marginDb: 0, sustained: false, score: 0 } };
    }
    if (aboveFloor(peerIds)) {
      clearMotionLeader();
      return { fresh: true, reason: 'audio', lead: audioLead(programPeerId, peerIds, t) };
    }
    clearAudioLeader();
    return { fresh: true, reason: 'motion', lead: motionLead(programPeerId, peerIds, t) };
  }

  function decision(action, reason, pacing, lead, peerId = null) {
    return {
      action,
      peerId,
      reason,
      phase: pacing.phase,
      holdRemainingMs: pacing.holdRemainingMs,
      cooldownRemainingMs: pacing.cooldownRemainingMs,
      marginDb: lead ? lead.marginDb : 0,
      motion: lead ? lead.score : 0,
    };
  }

  function act(choice, pacing, t, { warmPeerId, warmSince, warmPinned }) {
    const { lead } = choice;
    if (!choice.fresh) return decision('stay', 'silence', pacing, lead);
    if (!lead.peerId) return decision('stay', 'hysteresis', pacing, lead);
    if (warmPinned && lead.peerId !== warmPeerId) return decision('stay', 'pinned', pacing, lead);
    if (warmPeerId !== lead.peerId) return decision('arm', choice.reason, pacing, lead, lead.peerId);
    if (!lead.sustained) return decision('wait', 'sustain', pacing, lead, lead.peerId);
    if (pacing.phase === 'hold') return decision('wait', 'hold', pacing, lead, lead.peerId);
    if (pacing.phase === 'cooldown') return decision('wait', 'cooldown', pacing, lead, lead.peerId);
    const warmed = Boolean(warmSince) && (t - warmSince) >= prerollMs;
    if (!warmed) return decision('wait', 'preroll', pacing, lead, lead.peerId);
    return decision('cut', choice.reason, pacing, lead, lead.peerId);
  }

  return {
    snapshot,
    setPreset(id) {
      const next = PRESETS[id];
      if (!next) return null;
      if (next.id !== active.id) {
        active = next;
        clearAudioLeader();
        clearMotionLeader();
      }
      return snapshot();
    },
    noteCut() {
      everCut = true;
      lastCutAt = now();
      clearAudioLeader();
      clearMotionLeader();
      return snapshot();
    },
    forgetPeer(id) {
      levels.delete(id);
      motion.delete(id);
      if (audioLeaderId === id) clearAudioLeader();
      if (motionLeaderId === id) clearMotionLeader();
    },
    noteMotion(peerId, score) {
      const value = Math.max(0, Math.min(100, Math.round(Number(score))));
      if (!peerId || !Number.isFinite(value)) return;
      motion.set(peerId, { score: value, at: now() });
    },
    replaceLevels(sample) {
      levels = new Map();
      const entries = sample instanceof Map ? sample.entries() : Object.entries(sample || {});
      for (const [id, db] of entries) {
        const volume = Number(db);
        if (Number.isFinite(volume)) levels.set(id, volume);
      }
      sampleAt = now();
      hasSample = true;
    },
    gate({ manual = false, peerId, programPeerId, peerIds = [] } = {}) {
      if (manual) return { ok: true, override: true };
      const t = now();
      const pacing = phase(t);
      if (pacing.phase === 'hold') {
        return { ok: false, error: 'min-hold', retryAfterMs: pacing.holdRemainingMs };
      }
      if (pacing.phase === 'cooldown') {
        return { ok: false, error: 'cooldown', retryAfterMs: pacing.cooldownRemainingMs };
      }
      const choice = choose(programPeerId, peerIds, t);
      if (!choice.lead.sustained || choice.lead.peerId !== peerId) {
        return { ok: false, error: 'hysteresis', marginDb: choice.lead.marginDb };
      }
      return { ok: true, marginDb: choice.lead.marginDb };
    },
    decide({
      programPeerId = null,
      warmPeerId = null,
      warmSince = 0,
      warmPinned = false,
      peerIds = [],
    } = {}) {
      const t = now();
      return act(choose(programPeerId, peerIds, t), phase(t), t, { warmPeerId, warmSince, warmPinned });
    },
  };
}
