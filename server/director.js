// Deterministic pacing. No model, no learned director.
// Loudness is mediasoup's audio-level observer (dBov, higher is louder).
// There is no cheap motion score: the server never decodes preview frames.
// Presets are constants. Picking one does not cut and does not change who is on program.

export const SILENCE_DB = -127;
export const LEVEL_TTL_MS = 1000;
export const MOTION_SCORE = null;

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
  let leaderId = null;
  let leaderSince = 0;
  let levels = new Map();
  let hasSample = false;
  let sampleAt = 0;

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

  function challenger(programPeerId, peerIds, t) {
    if (!fresh(t)) {
      leaderId = null;
      leaderSince = 0;
      return { peerId: null, marginDb: 0, sustained: false, speaking: false, fresh: false };
    }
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
    if (!speaking) {
      leaderId = null;
      leaderSince = 0;
    } else if (bestId !== leaderId) {
      leaderId = bestId;
      leaderSince = t;
    }
    const sustained = speaking && (t - leaderSince) >= active.sustainMs;
    return { peerId: speaking ? bestId : null, marginDb, sustained, speaking, fresh: true };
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
      motion: MOTION_SCORE,
    };
  }

  return {
    snapshot,
    setPreset(id) {
      const next = PRESETS[id];
      if (!next) return null;
      if (next.id !== active.id) {
        active = next;
        leaderId = null;
        leaderSince = 0;
      }
      return snapshot();
    },
    noteCut() {
      everCut = true;
      lastCutAt = now();
      leaderId = null;
      leaderSince = 0;
      return snapshot();
    },
    forgetPeer(id) {
      levels.delete(id);
      if (leaderId === id) {
        leaderId = null;
        leaderSince = 0;
      }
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
      const lead = challenger(programPeerId, peerIds, t);
      if (!lead.sustained || lead.peerId !== peerId) {
        return { ok: false, error: 'hysteresis', marginDb: lead.marginDb };
      }
      return { ok: true, marginDb: lead.marginDb };
    },
    decide({
      programPeerId = null,
      warmPeerId = null,
      warmSince = 0,
      warmPinned = false,
      peerIds = [],
    } = {}) {
      const t = now();
      const pacing = phase(t);
      const lead = challenger(programPeerId, peerIds, t);
      if (!lead.fresh) return decision('stay', 'silence', pacing, lead);
      if (!lead.speaking) return decision('stay', 'hysteresis', pacing, lead);
      if (warmPinned && lead.peerId !== warmPeerId) return decision('stay', 'pinned', pacing, lead);
      if (warmPeerId !== lead.peerId) return decision('arm', 'audio', pacing, lead, lead.peerId);
      if (!lead.sustained) return decision('wait', 'sustain', pacing, lead, lead.peerId);
      if (pacing.phase === 'hold') return decision('wait', 'hold', pacing, lead, lead.peerId);
      if (pacing.phase === 'cooldown') return decision('wait', 'cooldown', pacing, lead, lead.peerId);
      const warmed = Boolean(warmSince) && (t - warmSince) >= prerollMs;
      if (!warmed) return decision('wait', 'preroll', pacing, lead, lead.peerId);
      return decision('cut', 'audio', pacing, lead, lead.peerId);
    },
  };
}
