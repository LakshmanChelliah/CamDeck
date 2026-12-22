import test from 'node:test';
import assert from 'node:assert/strict';
import { incomingBitrateCap, PREVIEW, PROGRAM, AUDIO_HEADROOM, uplinkFor } from './policy.js';
import { createSwitcher } from './switcher.js';

test('a five-camera room keeps full bitrate on program plus one warm camera', () => {
  const switcher = createSwitcher();
  for (const id of ['a', 'b', 'c', 'd', 'e']) switcher.addPeer(id);
  const view = switcher.snapshot();
  const hot = view.peerIds.filter((id) => uplinkFor(id, view).program);
  assert.deepEqual(hot, ['a', 'b']);
  assert.equal(uplinkFor('c', view).role, 'preview');
  assert.equal(uplinkFor('a', view).role, 'program');
  assert.equal(uplinkFor('b', view).role, 'warm');
});

test('the incoming cap matches the uplink role', () => {
  const cold = incomingBitrateCap({ program: false });
  const hot = incomingBitrateCap({ program: true });
  assert.equal(cold, PREVIEW.maxBitrate + AUDIO_HEADROOM);
  assert.equal(hot, PROGRAM.maxBitrate + PREVIEW.maxBitrate + AUDIO_HEADROOM);
  assert.ok(hot > cold);
});

test('manual cut enforces min-hold and swaps the warm slot', () => {
  let nowMs = 10_000;
  const switcher = createSwitcher({ now: () => nowMs, minHoldMs: 1500 });
  switcher.addPeer('a');
  switcher.addPeer('b');
  switcher.addPeer('c');
  const armed = switcher.arm('c');
  assert.equal(armed.warmPeerId, 'c');
  assert.equal(armed.releasedPeerId, 'b');
  assert.equal(switcher.cut('b').error, 'not-armed');
  const cut = switcher.cut('c');
  assert.equal(cut.error, undefined);
  assert.equal(cut.programPeerId, 'c');
  assert.equal(cut.warmPeerId, 'a');
  nowMs += 500;
  const held = switcher.cut('a');
  assert.equal(held.error, 'min-hold');
  assert.equal(held.retryAfterMs, 1000);
  nowMs += 1000;
  const back = switcher.cut();
  assert.equal(back.programPeerId, 'a');
  assert.equal(back.warmPeerId, 'c');
});

test('the program camera leaving promotes warm and arms another guest', () => {
  const switcher = createSwitcher();
  switcher.addPeer('a');
  switcher.addPeer('b');
  switcher.addPeer('c');
  const next = switcher.removePeer('a');
  assert.equal(next.programPeerId, 'b');
  assert.equal(next.warmPeerId, 'c');
});

test('the room refuses a seventh guest', () => {
  const switcher = createSwitcher({ maxGuests: 6 });
  for (let i = 0; i < 6; i += 1) switcher.addPeer(`g${i}`);
  assert.throws(() => switcher.addPeer('overflow'), /room full/);
});
