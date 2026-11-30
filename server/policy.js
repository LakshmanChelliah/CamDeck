import { DEFAULT_PRESET_ID, PRESETS } from './director.js';

// Asymmetric bitrate is the product constraint.
// Every guest always sends a tiny preview. The 720p encode exists only for the
// program camera and the single armed next camera. The server never composites
// full feeds; it forwards one program picture and the already-separate previews.

export const PREVIEW = Object.freeze({
  width: 320,
  height: 180,
  frameRate: 8,
  maxBitrate: 120_000,
});

export const PROGRAM = Object.freeze({
  width: 1280,
  height: 720,
  frameRate: 24,
  maxBitrate: 1_500_000,
});

export const AUDIO_HEADROOM = 80_000;

// Fast-preset hold. The live clock is the director preset, not this number.
export const MIN_HOLD_MS = 1_500;

// How long a newly armed camera should be encoding before a cut is expected to be clean.
// The UI shows "Warming" for this long; it does not block a forced cut.
export const PREROLL_MS = 400;

export const WARM_SLOTS = 1;
export const MAX_GUESTS = 6;

export function uplinkFor(peerId, { programPeerId, warmPeerId }) {
  let role = 'preview';
  if (peerId && peerId === programPeerId) role = 'program';
  else if (peerId && peerId === warmPeerId) role = 'warm';
  return {
    preview: true,
    program: role !== 'preview',
    role,
  };
}

export function incomingBitrateCap(uplink) {
  if (uplink.program) return PROGRAM.maxBitrate + PREVIEW.maxBitrate + AUDIO_HEADROOM;
  return PREVIEW.maxBitrate + AUDIO_HEADROOM;
}

export function publicPolicy() {
  const selected = PRESETS[DEFAULT_PRESET_ID];
  return {
    preview: PREVIEW,
    program: PROGRAM,
    minHoldMs: selected.minHoldMs,
    prerollMs: PREROLL_MS,
    warmSlots: WARM_SLOTS,
    maxGuests: MAX_GUESTS,
    defaultPreset: DEFAULT_PRESET_ID,
    presets: Object.values(PRESETS).map((preset) => ({
      id: preset.id,
      label: preset.label,
      name: preset.name,
      minHoldMs: preset.minHoldMs,
      cooldownMs: preset.cooldownMs,
      hysteresisDb: preset.hysteresisDb,
      minSpeechDb: preset.minSpeechDb,
      sustainMs: preset.sustainMs,
      motionFloor: preset.motionFloor,
      motionLead: preset.motionLead,
    })),
  };
}
