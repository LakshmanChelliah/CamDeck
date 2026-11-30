import QRCode from 'qrcode';
import { publicPolicy } from './policy.js';

function send(ws, message) {
  if (ws.readyState !== 1) return;
  ws.send(JSON.stringify(message));
}

export function attachSignaling(wss, ctx) {
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 15000);
  wss.on('close', () => clearInterval(heartbeat));

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.session = null;
    ws.on('pong', () => { ws.isAlive = true; });
    send(ws, { event: 'welcome', publicOrigin: ctx.origin(), policy: publicPolicy() });

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg || typeof msg.action !== 'string' || typeof msg.id !== 'number') return;
      try {
        const data = await dispatch(ws, msg, ctx);
        send(ws, { id: msg.id, ok: true, data });
      } catch (error) {
        send(ws, {
          id: msg.id,
          ok: false,
          error: error.message || 'error',
          retryAfterMs: error.retryAfterMs,
        });
      }
    });

    ws.on('close', () => {
      const room = ctx.current();
      if (!room || room.closed || !ws.session || ws.session.roomId !== room.id) return;
      void room.removePeer(ws.session.peerId);
    });
  });
}

async function dispatch(ws, msg, ctx) {
  if (msg.action === 'createRoom') {
    const room = await ctx.openRoom();
    const joinUrl = `${ctx.origin()}/g/${room.id}`;
    const qrDataUrl = await QRCode.toDataURL(joinUrl, {
      margin: 1,
      width: 480,
      color: { dark: '#14120e', light: '#f6f1e7' },
    });
    return { roomId: room.id, hostKey: room.hostKey, joinUrl, qrDataUrl };
  }

  if (msg.action === 'join') {
    const room = ctx.current();
    if (!room || room.closed || room.id !== msg.roomId) throw new Error('unknown room');
    const { peer, payload } = await room.join({
      ws,
      role: msg.role,
      hostKey: msg.hostKey,
      name: msg.name,
    });
    ws.session = { roomId: room.id, peerId: peer.id };
    return payload;
  }

  if (msg.action === 'invite') {
    const room = ctx.current();
    if (!room || room.closed || !ws.session || ws.session.roomId !== room.id) throw new Error('not joined');
    const peer = room.getPeer(ws.session.peerId);
    if (peer.role !== 'host') throw new Error('only the host');
    const joinUrl = `${ctx.origin()}/g/${room.id}`;
    const qrDataUrl = await QRCode.toDataURL(joinUrl, {
      margin: 1,
      width: 480,
      color: { dark: '#14120e', light: '#f6f1e7' },
    });
    return { roomId: room.id, joinUrl, qrDataUrl };
  }

  const room = ctx.current();
  if (!room || room.closed || !ws.session || ws.session.roomId !== room.id) throw new Error('not joined');
  const peer = room.getPeer(ws.session.peerId);

  if (msg.action === 'createTransport') return room.createTransport(peer, msg.direction);
  if (msg.action === 'connectTransport') return room.connectTransport(peer, msg.transportId, msg.dtlsParameters);
  if (msg.action === 'produce') {
    return room.produce(peer, {
      transportId: msg.transportId,
      kind: msg.kind,
      rtpParameters: msg.rtpParameters,
      source: msg.source,
    });
  }
  if (msg.action === 'pauseProducer') return room.setProducerPaused(peer, msg.producerId, true);
  if (msg.action === 'resumeProducer') return room.setProducerPaused(peer, msg.producerId, false);
  if (msg.action === 'consume') {
    return room.consume(peer, { producerId: msg.producerId, rtpCapabilities: msg.rtpCapabilities });
  }
  if (msg.action === 'resumeConsumer') return room.resumeConsumer(peer, msg.consumerId);
  if (msg.action === 'closeConsumer') return room.closeConsumer(peer, msg.consumerId);
  if (msg.action === 'arm') return room.arm(peer, msg.peerId);
  if (msg.action === 'cut') return room.cut(peer, msg.peerId);
  if (msg.action === 'setPreset') return room.setPreset(peer, msg.presetId);
  if (msg.action === 'record') return room.record(peer);
  if (msg.action === 'stopRecord') return room.stopRecord(peer);
  if (msg.action === 'setAllCameras') return room.setAllCameras(peer, msg.enabled);
  if (msg.action === 'motion') return room.noteMotion(peer, msg.score);
  throw new Error('unknown action');
}
