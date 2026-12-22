import test from 'node:test';
import assert from 'node:assert/strict';
import * as mediasoup from 'mediasoup';
import { mediaCodecs } from './codecs.js';

test('mediasoup worker can announce a local WebRTC address', async () => {
  const worker = await mediasoup.createWorker({ logLevel: 'none' });
  try {
    const router = await worker.createRouter({ mediaCodecs });
    assert.ok(router.rtpCapabilities.codecs.some((codec) => codec.mimeType.toLowerCase() === 'audio/opus'));
    const transport = await router.createWebRtcTransport({
      listenInfos: [
        {
          protocol: 'udp',
          ip: '0.0.0.0',
          announcedAddress: '127.0.0.1',
          exposeInternalIp: false,
          portRange: { min: 42000, max: 42010 },
        },
        {
          protocol: 'tcp',
          ip: '0.0.0.0',
          announcedAddress: '127.0.0.1',
          exposeInternalIp: false,
          portRange: { min: 42011, max: 42020 },
        },
      ],
      initialAvailableOutgoingBitrate: 600000,
    });
    assert.ok(transport.iceCandidates.some((candidate) => candidate.address === '127.0.0.1'));
    transport.close();
  } finally {
    worker.close();
  }
});
