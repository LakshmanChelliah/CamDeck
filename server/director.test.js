import test from 'node:test';
import assert from 'node:assert/strict';
import { createDirector, DEFAULT_PRESET_ID, MOTION_FLOOR, PRESETS } from './director.js';

test('the three presets are fixed constants', () => {
  assert.equal(DEFAULT_PRESET_ID, 'podcast');
  assert.equal(MOTION_FLOOR, 8);
  assert.deepEqual(
    [PRESETS.podcast.name, PRESETS.hype.name, PRESETS['host-anchor'].name, PRESETS.game.name],
    ['Podcast/Chill', 'Hype/Sports', 'Host-anchor', 'Game'],
  );
  assert.equal(PRESETS.podcast.label, 'Podcast');
  assert.equal(PRESETS.hype.label, 'Hype');
  assert.equal(PRESETS['host-anchor'].label, 'Host-anchor');
  assert.equal(PRESETS.game.label, 'Game');
  assert.equal(PRESETS.podcast.minHoldMs, 6_000);
  assert.equal(PRESETS.podcast.cooldownMs, 3_000);
  assert.equal(PRESETS.podcast.hysteresisDb, 8);
  assert.equal(PRESETS.podcast.minSpeechDb, -45);
  assert.equal(PRESETS.podcast.sustainMs, 1_200);
  assert.equal(PRESETS.hype.minHoldMs, 1_500);
  assert.equal(PRESETS.hype.cooldownMs, 800);
  assert.equal(PRESETS.hype.hysteresisDb, 3);
  assert.equal(PRESETS.hype.minSpeechDb, -50);
  assert.equal(PRESETS.hype.sustainMs, 400);
  assert.equal(PRESETS['host-anchor'].minHoldMs, 4_000);
  assert.equal(PRESETS['host-anchor'].cooldownMs, 2_000);
  assert.equal(PRESETS['host-anchor'].hysteresisDb, 12);
  assert.equal(PRESETS['host-anchor'].minSpeechDb, -42);
  assert.equal(PRESETS['host-anchor'].sustainMs, 1_800);
  assert.equal(PRESETS.podcast.motionFloor, 8);
  assert.equal(PRESETS.podcast.motionLead, 8);
  assert.equal(PRESETS.hype.motionFloor, 8);
  assert.equal(PRESETS.hype.motionLead, 3);
  assert.equal(PRESETS['host-anchor'].motionFloor, 8);
  assert.equal(PRESETS['host-anchor'].motionLead, 12);
  assert.equal(PRESETS.game.minHoldMs, 1_200);
  assert.equal(PRESETS.game.cooldownMs, 600);
  assert.equal(PRESETS.game.hysteresisDb, 3);
  assert.equal(PRESETS.game.minSpeechDb, -50);
  assert.equal(PRESETS.game.sustainMs, 400);
  assert.equal(PRESETS.game.motionFloor, 4);
  assert.equal(PRESETS.game.motionLead, 2);
  assert.ok(PRESETS.game.minHoldMs < PRESETS.hype.minHoldMs);
  assert.ok(PRESETS.game.cooldownMs < PRESETS.hype.cooldownMs);
  assert.ok(PRESETS.game.motionFloor < PRESETS.hype.motionFloor);
  assert.ok(PRESETS.game.motionLead < PRESETS.hype.motionLead);
  assert.ok(PRESETS.hype.minHoldMs < PRESETS['host-anchor'].minHoldMs);
  assert.ok(PRESETS['host-anchor'].minHoldMs < PRESETS.podcast.minHoldMs);
  assert.ok(PRESETS.hype.hysteresisDb < PRESETS.podcast.hysteresisDb);
  assert.ok(PRESETS.podcast.hysteresisDb < PRESETS['host-anchor'].hysteresisDb);
});

test('an automatic cut is refused during hold, cooldown, and hysteresis', () => {
  let nowMs = 0;
  const director = createDirector({ now: () => nowMs, preset: 'hype', prerollMs: 400 });
  director.noteCut();
  nowMs = 100;
  const held = director.gate({ manual: false, peerId: 'b', programPeerId: 'a', peerIds: ['a', 'b'] });
  assert.equal(held.ok, false);
  assert.equal(held.error, 'min-hold');
  assert.equal(held.retryAfterMs, 1_400);

  nowMs = 1_500;
  assert.equal(director.snapshot().phase, 'cooldown');
  const cooling = director.gate({ manual: false, peerId: 'b', programPeerId: 'a', peerIds: ['a', 'b'] });
  assert.equal(cooling.error, 'cooldown');
  assert.equal(cooling.retryAfterMs, 800);

  nowMs = 2_300;
  assert.equal(director.snapshot().phase, 'ready');
  director.replaceLevels(new Map([['a', -20], ['b', -18]]));
  const quiet = director.gate({ manual: false, peerId: 'b', programPeerId: 'a', peerIds: ['a', 'b'] });
  assert.equal(quiet.error, 'hysteresis');

  director.replaceLevels(new Map([['a', -40], ['b', -20]]));
  const early = director.gate({ manual: false, peerId: 'b', programPeerId: 'a', peerIds: ['a', 'b'] });
  assert.equal(early.error, 'hysteresis');
  nowMs += 400;
  const open = director.gate({ manual: false, peerId: 'b', programPeerId: 'a', peerIds: ['a', 'b'] });
  assert.equal(open.ok, true);
  const cut = director.decide({
    programPeerId: 'a',
    warmPeerId: 'b',
    warmSince: nowMs - 400,
    warmPinned: false,
    peerIds: ['a', 'b'],
  });
  assert.equal(cut.action, 'cut');
  assert.equal(cut.reason, 'audio');
  assert.equal(cut.motion, 0);
});

test('a manual override is allowed inside hold, cooldown, and hysteresis', () => {
  let nowMs = 0;
  const director = createDirector({ now: () => nowMs, preset: 'podcast' });
  director.noteCut();
  nowMs = 200;
  director.replaceLevels(new Map([['a', -10], ['b', -10]]));
  const override = director.gate({ manual: true, peerId: 'b', programPeerId: 'a', peerIds: ['a', 'b'] });
  assert.equal(override.ok, true);
  assert.equal(override.override, true);
  const blocked = director.gate({ manual: false, peerId: 'b', programPeerId: 'a', peerIds: ['a', 'b'] });
  assert.equal(blocked.error, 'min-hold');
});

test('the loud camera is armed before it is cut, and a pinned next camera stays', () => {
  let nowMs = 5_000;
  const director = createDirector({ now: () => nowMs, preset: 'hype', prerollMs: 400 });
  director.replaceLevels(new Map([['a', -55], ['b', -28]]));
  const arm = director.decide({
    programPeerId: 'a',
    warmPeerId: 'a-prev',
    warmSince: 0,
    warmPinned: false,
    peerIds: ['a', 'b', 'c'],
  });
  assert.equal(arm.action, 'arm');
  assert.equal(arm.peerId, 'b');
  assert.equal(arm.motion, 0);

  nowMs += 400;
  const waiting = director.decide({
    programPeerId: 'a',
    warmPeerId: 'b',
    warmSince: nowMs,
    warmPinned: false,
    peerIds: ['a', 'b', 'c'],
  });
  assert.equal(waiting.action, 'wait');
  assert.equal(waiting.reason, 'preroll');

  const pinned = director.decide({
    programPeerId: 'a',
    warmPeerId: 'c',
    warmSince: nowMs - 1_000,
    warmPinned: true,
    peerIds: ['a', 'b', 'c'],
  });
  assert.equal(pinned.action, 'stay');
  assert.equal(pinned.reason, 'pinned');
});

test('speech under the floor and a stale sample do not cut', () => {
  let nowMs = 0;
  const director = createDirector({ now: () => nowMs, preset: 'hype', prerollMs: 0 });
  director.replaceLevels(new Map([['a', -127], ['b', -55]]));
  nowMs = 500;
  const floor = director.decide({
    programPeerId: 'a',
    warmPeerId: 'b',
    warmSince: 0,
    peerIds: ['a', 'b'],
  });
  assert.equal(floor.action, 'stay');
  assert.equal(floor.reason, 'hysteresis');

  nowMs = 2_000;
  const stale = director.decide({
    programPeerId: 'a',
    warmPeerId: 'b',
    warmSince: 0,
    peerIds: ['a', 'b'],
  });
  assert.equal(stale.action, 'stay');
  assert.equal(stale.reason, 'silence');
});

test('host-anchor is stickier than podcast for the same margin', () => {
  let nowMs = 0;
  const director = createDirector({ now: () => nowMs, preset: 'podcast', prerollMs: 400 });
  director.replaceLevels(new Map([['a', -30], ['b', -21]]));
  const podcast = director.decide({
    programPeerId: 'a',
    warmPeerId: null,
    peerIds: ['a', 'b'],
  });
  assert.equal(podcast.action, 'arm');
  director.setPreset('host-anchor');
  const anchor = director.decide({
    programPeerId: 'a',
    warmPeerId: null,
    peerIds: ['a', 'b'],
  });
  assert.equal(anchor.action, 'stay');
  assert.equal(anchor.reason, 'hysteresis');
});

test('motion cuts a quiet room only when no mic is over the speech floor', () => {
  let nowMs = 0;
  const director = createDirector({ now: () => nowMs, preset: 'hype', prerollMs: 400 });
  director.replaceLevels(new Map([['a', -80], ['b', -80]]));
  director.noteMotion('a', 2);
  director.noteMotion('b', 30);
  const early = director.decide({
    programPeerId: 'a',
    warmPeerId: 'b',
    warmSince: -1_000,
    peerIds: ['a', 'b'],
  });
  assert.equal(early.action, 'wait');
  assert.equal(early.reason, 'sustain');
  nowMs = 400;
  const cut = director.decide({
    programPeerId: 'a',
    warmPeerId: 'b',
    warmSince: -1_000,
    peerIds: ['a', 'b'],
  });
  assert.equal(cut.action, 'cut');
  assert.equal(cut.reason, 'motion');
  assert.equal(cut.motion, 30);
  const open = director.gate({ manual: false, peerId: 'b', programPeerId: 'a', peerIds: ['a', 'b'] });
  assert.equal(open.ok, true);

  director.noteCut();
  nowMs = 500;
  director.replaceLevels(new Map([['a', -80], ['b', -80]]));
  director.noteMotion('b', 40);
  const held = director.gate({ manual: false, peerId: 'b', programPeerId: 'a', peerIds: ['a', 'b'] });
  assert.equal(held.error, 'min-hold');

  nowMs = 3_000;
  director.replaceLevels(new Map([['a', -80], ['b', -80]]));
  director.noteMotion('a', 20);
  director.noteMotion('b', 22);
  const close = director.decide({
    programPeerId: 'a',
    warmPeerId: 'b',
    warmSince: 0,
    peerIds: ['a', 'b'],
  });
  assert.equal(close.action, 'stay');
  assert.equal(close.reason, 'hysteresis');

  director.replaceLevels(new Map([['a', -30], ['b', -70]]));
  director.noteMotion('a', 2);
  director.noteMotion('b', 40);
  const speaking = director.decide({
    programPeerId: 'a',
    warmPeerId: 'b',
    warmSince: -1_000,
    peerIds: ['a', 'b'],
  });
  assert.equal(speaking.action, 'stay');
  assert.equal(speaking.reason, 'hysteresis');
});

test('game cuts on a small motion lead that hype still ignores', () => {
  let nowMs = 0;
  const hype = createDirector({ now: () => nowMs, preset: 'hype', prerollMs: 0 });
  hype.replaceLevels(new Map([['a', -80], ['b', -80]]));
  hype.noteMotion('a', 2);
  hype.noteMotion('b', 5);
  nowMs = 400;
  const ignored = hype.decide({
    programPeerId: 'a',
    warmPeerId: 'b',
    warmSince: -1_000,
    peerIds: ['a', 'b'],
  });
  assert.equal(ignored.action, 'stay');

  const game = createDirector({ now: () => nowMs, preset: 'game', prerollMs: 0 });
  game.replaceLevels(new Map([['a', -80], ['b', -80]]));
  game.noteMotion('a', 2);
  game.noteMotion('b', 5);
  const early = game.decide({
    programPeerId: 'a',
    warmPeerId: 'b',
    warmSince: -1_000,
    peerIds: ['a', 'b'],
  });
  assert.equal(early.action, 'wait');
  assert.equal(early.reason, 'sustain');
  nowMs += 400;
  const cut = game.decide({
    programPeerId: 'a',
    warmPeerId: 'b',
    warmSince: -1_000,
    peerIds: ['a', 'b'],
  });
  assert.equal(cut.action, 'cut');
  assert.equal(cut.reason, 'motion');
  assert.equal(cut.motion, 5);

  game.noteMotion('a', 4);
  game.noteMotion('b', 5);
  const thin = game.decide({
    programPeerId: 'a',
    warmPeerId: 'b',
    warmSince: -1_000,
    peerIds: ['a', 'b'],
  });
  assert.equal(thin.action, 'stay');
  assert.equal(thin.reason, 'hysteresis');

  game.replaceLevels(new Map([['a', -30], ['b', -70]]));
  game.noteMotion('a', 1);
  game.noteMotion('b', 40);
  const speaking = game.decide({
    programPeerId: 'a',
    warmPeerId: 'b',
    warmSince: -1_000,
    peerIds: ['a', 'b'],
  });
  assert.equal(speaking.action, 'stay');
  assert.equal(speaking.reason, 'hysteresis');
});

test('changing preset retimes the gates and does not count as a cut', () => {
  let nowMs = 0;
  const director = createDirector({ now: () => nowMs, preset: 'podcast' });
  assert.equal(director.setPreset('nope'), null);
  assert.equal(director.snapshot().presetId, 'podcast');
  director.noteCut();
  nowMs = 2_000;
  const next = director.setPreset('hype');
  assert.equal(next.everCut, true);
  assert.equal(next.presetId, 'hype');
  assert.equal(next.phase, 'cooldown');
  assert.equal(next.holdRemainingMs, 0);
  assert.equal(next.cooldownRemainingMs, 300);
});
