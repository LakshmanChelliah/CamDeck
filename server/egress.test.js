import test from 'node:test';
import assert from 'node:assert/strict';
import { consumerSdp } from './sdp.js';
import { cameraFileName, egressAction, shouldStartFfmpeg, syncMark } from './egress.js';

test('ffmpeg sdp follows the primary codec and ignores a fixed ssrc', () => {
  const sdp = consumerSdp({
    kind: 'video',
    rtpParameters: {
      codecs: [
        { mimeType: 'video/VP8', payloadType: 101, clockRate: 90000, parameters: {} },
        { mimeType: 'video/rtx', payloadType: 102, clockRate: 90000, parameters: { apt: 101 } },
      ],
    },
  }, 5004);
  assert.match(sdp, /m=video 5004 RTP\/AVP 101/);
  assert.match(sdp, /a=rtpmap:101 VP8\/90000/);
  assert.match(sdp, /a=recvonly/);
  assert.doesNotMatch(sdp, /a=ssrc:/);
  assert.doesNotMatch(sdp, /rtx/);
});

test('a cut swaps the program picture and does not restart the audio mix', () => {
  const prev = { running: true, videoProducerId: 'v1', videoCodec: 'video/H264', audioKey: 'a1,a2' };
  const next = { videoProducerId: 'v2', videoCodec: 'video/H264', audioProducerIds: ['a1', 'a2'] };
  assert.equal(egressAction(prev, next), 'swap');
});

test('a guest joining restarts egress because the mix gained a mic', () => {
  const prev = { running: true, videoProducerId: 'v1', videoCodec: 'video/VP8', audioKey: 'a1' };
  const next = { videoProducerId: 'v1', videoCodec: 'video/VP8', audioProducerIds: ['a1', 'a2'] };
  assert.equal(egressAction(prev, next), 'restart');
});

test('camera files are named apart from the program and share one clock mark', () => {
  assert.equal(cameraFileName(1, 'Host'), 'cam-1-host.flv');
  assert.equal(cameraFileName(2, 'Camera A'), 'cam-2-camera-a.flv');
  assert.equal(
    syncMark({ t0: '2026-11-30T22:03:12.345Z', offsetMs: 40 }),
    't0=2026-11-30T22:03:12.345Z;offsetMs=40',
  );
});

test('ffmpeg stays down until Record and a program picture both exist', () => {
  assert.equal(shouldStartFfmpeg({ recording: false, videoProducerId: 'v1' }), false);
  assert.equal(shouldStartFfmpeg({ recording: true, videoProducerId: null }), false);
  assert.equal(shouldStartFfmpeg({ recording: true, videoProducerId: 'v1' }), true);
});

test('egress stays idle until a program picture exists', () => {
  assert.equal(egressAction(null, { videoProducerId: null, videoCodec: null, audioProducerIds: ['a1'] }), 'idle');
  assert.equal(egressAction(null, { videoProducerId: 'v1', videoCodec: 'video/VP8', audioProducerIds: [] }), 'start');
});
