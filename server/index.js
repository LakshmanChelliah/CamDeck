import { createServer } from 'node:https';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import * as mediasoup from 'mediasoup';
import { ensureCert } from './cert.js';
import { loadConfig } from './config.js';
import { createRoom } from './room.js';
import { attachSignaling } from './signaling.js';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web');
const certDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../certs');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  if (body === undefined) res.end();
  else res.end(body);
}

async function handleHttp(req, res, ctx) {
  const url = new URL(req.url || '/', 'https://camdeck.local');
  const { pathname } = url;
  if (pathname === '/ws') {
    if (!req.headers.upgrade) send(res, 404, 'Not found');
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, 'Method not allowed');
    return;
  }
  if (pathname === '/api/state') {
    const room = ctx.current();
    send(res, 200, JSON.stringify(room && !room.closed ? room.dump() : { room: null }), 'application/json; charset=utf-8');
    return;
  }
  let filePath = null;
  if (pathname === '/' || pathname === '/host') filePath = path.join(webRoot, 'host.html');
  else if (pathname === '/join' || pathname === '/g' || pathname.startsWith('/g/')) filePath = path.join(webRoot, 'guest.html');
  else if (pathname.startsWith('/dist/') || pathname.startsWith('/public/')) {
    const rel = pathname.slice(1);
    const candidate = path.normalize(path.join(webRoot, rel));
    if (candidate.startsWith(webRoot + path.sep)) filePath = candidate;
  }
  if (!filePath) {
    send(res, 404, 'Not found');
    return;
  }
  try {
    const body = await fs.readFile(filePath);
    const type = TYPES[path.extname(filePath)] || 'application/octet-stream';
    send(res, 200, req.method === 'HEAD' ? undefined : body, type);
  } catch {
    send(res, 404, 'Not found');
  }
}

export async function start() {
  const config = loadConfig();
  const tls = await ensureCert(certDir, [config.announcedIp]);
  const worker = await mediasoup.createWorker({ logLevel: 'warn' });
  worker.on('died', () => {
    console.error('[camdeck] mediasoup worker died');
    process.exit(1);
  });

  let room = null;
  let boundPort = config.port;
  const ctx = {
    origin() { return `https://${config.announcedIp}:${boundPort}`; },
    current() { return room; },
    async openRoom() {
      if (room) await room.close();
      room = await createRoom({ worker, config });
      return room;
    },
  };

  const server = createServer({ cert: tls.cert, key: tls.key }, (req, res) => {
    handleHttp(req, res, ctx).catch((error) => {
      console.warn('[camdeck] http', error.message || error);
      if (!res.headersSent) send(res, 500, 'error');
    });
  });
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1_000_000 });
  attachSignaling(wss, ctx);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, '0.0.0.0', resolve);
  });
  boundPort = server.address().port;
  const origin = ctx.origin();
  console.log(`[camdeck] ${origin}`);
  console.log(`[camdeck] announced ${config.announcedIp}  rtp ${config.rtcPortRange.min}-${config.rtcPortRange.max}`);
  if (config.egressUrl) console.log('[camdeck] egress configured');
  else console.log('[camdeck] egress off (set EGRESS_URL=file:/absolute/out.flv or rtmp://...)');

  return {
    origin,
    port: boundPort,
    announcedIp: config.announcedIp,
    async close() {
      if (room) await room.close();
      wss.close();
      await new Promise((resolve) => server.close(resolve));
      worker.close();
    },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
const running = start();
const shutdown = () => {
  running.then((server) => server.close()).finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
running.catch((error) => {
  console.error('[camdeck]', error);
  process.exit(1);
});
}
