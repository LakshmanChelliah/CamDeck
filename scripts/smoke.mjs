import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import puppeteer from 'puppeteer-core';
import WebSocket from 'ws';

const execFileAsync = promisify(execFile);
const artifactDir = '/opt/cursor/artifacts';
const chrome = process.env.CHROME_PATH || '/usr/local/bin/google-chrome';
fs.mkdirSync(artifactDir, { recursive: true });

async function getJson(url) {
  const body = await new Promise((resolve, reject) => {
    const req = https.get(url, { rejectUnauthorized: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.setTimeout(3000, () => {
      req.destroy();
      reject(new Error('socket timeout'));
    });
    req.on('error', reject);
  });
  return JSON.parse(body);
}

function startServer(extraEnv) {
  const child = spawn(process.execPath, ['server/index.js'], {
    env: { ...process.env, PORT: '0', ANNOUNCED_IP: '127.0.0.1', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  const collect = (chunk) => {
    log += chunk.toString();
    if (log.length > 20000) log = log.slice(-20000);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const origin = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not listen\n${log}`)), 15000);
    const watch = () => {
      const match = log.match(/\[camdeck\] (https:\/\/127\.0\.0\.1:\d+)/);
      if (!match) return;
      clearTimeout(timer);
      resolve(match[1]);
    };
    child.stdout.on('data', watch);
    child.stderr.on('data', watch);
    watch();
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited ${code}\n${log}`));
    });
  });
  return {
    child,
    origin,
    log: () => log,
    async stop() {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2000);
        child.on('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

async function launchBrowser() {
  return puppeteer.launch({
    executablePath: chrome,
    headless: true,
    acceptInsecureCerts: true,
    protocolTimeout: 600000,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--ignore-certificate-errors',
    ],
  });
}

async function waitFor(fn, label, timeout = 20000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try {
      const value = await fn();
      if (value) return value;
      last = value;
    } catch (error) {
      last = error.message || String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

const poll = { timeout: 20000, polling: 200 };

function directorSocket(origin) {
  const ws = new WebSocket(`${origin.replace('https://', 'wss://')}/ws`, { rejectUnauthorized: false });
  let next = 1;
  const pending = new Map();
  const opened = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.on('message', (buf) => {
    const msg = JSON.parse(buf.toString());
    if (!msg.id || !pending.has(msg.id)) return;
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.ok) resolve(msg.data);
    else reject(new Error(msg.error || 'request failed'));
  });
  return {
    async request(action, data = {}) {
      await opened;
      const id = next;
      next += 1;
      const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      ws.send(JSON.stringify({ id, action, ...data }));
      return result;
    },
    close() { ws.close(); },
  };
}

const ui = startServer({ EGRESS_URL: '' });
try {
  const origin = await ui.origin;
  const browser = await launchBrowser();
  try {
    const host = await browser.newPage();
    await host.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await host.goto(origin, { waitUntil: 'domcontentloaded' });
    await host.waitForFunction(() => document.documentElement.dataset.camdeck === 'host', poll);
    console.log('switcher: room ready');
    await host.click('#create');
    await host.waitForFunction(() => {
      const input = document.querySelector('#join-url');
      return input && input.value.includes('/g/');
    }, poll);
    const joinUrl = await host.$eval('#join-url', (input) => input.value);
    const creds = JSON.parse(await host.evaluate(() => sessionStorage.getItem('camdeck-host')));

    async function addGuest(name) {
      const page = await browser.newPage();
      await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
      await page.goto(joinUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.documentElement.dataset.camdeck === 'guest', poll);
      await page.type('#name', name);
      await page.click('#start');
      await page.waitForFunction(() => document.body.dataset.role, poll);
      return page;
    }

    const guestA = await addGuest('Camera A');
    await host.waitForFunction(() => {
      const video = document.querySelector('.tile video');
      return video && video.videoWidth > 0;
    }, poll);
    const guestB = await addGuest('Camera B');
    const guestC = await addGuest('Camera C');
    await host.waitForFunction(() => (
      [...document.querySelectorAll('.tile video')].filter((video) => video.videoWidth > 0).length === 3
    ), poll);
    console.log('switcher: three previews');
    await host.screenshot({ path: path.join(artifactDir, 'camdeck-grid.png') });
    await guestA.screenshot({ path: path.join(artifactDir, 'camdeck-guest.png') });
    const settled = await waitFor(async () => {
      const state = await getJson(`${origin}/api/state`);
      const programs = (state.guests || []).flatMap((guest) => guest.producers.filter((producer) => producer.source === 'program'));
      const audios = (state.guests || []).flatMap((guest) => guest.producers.filter((producer) => producer.source === 'audio'));
      const paused = programs.filter((producer) => producer.paused);
      const caps = new Set((state.guests || []).map((guest) => guest.bitrateCap));
      if (programs.length !== 3 || paused.length !== 1 || audios.length !== 3) return null;
      if (audios.some((producer) => producer.paused)) return null;
      if (caps.size !== 2) return null;
      return state;
    }, 'asymmetric program pause');

    const cold = settled.guests.find((guest) => guest.producers.some((producer) => producer.source === 'program' && producer.paused));
    const hotCap = settled.guests.find((guest) => guest.id !== cold.id).bitrateCap;
    if (!(cold.bitrateCap < hotCap)) throw new Error(`cold cap ${cold.bitrateCap} is not below ${hotCap}`);
    const audioIds = settled.guests.flatMap((guest) => guest.producers.filter((producer) => producer.source === 'audio').map((producer) => producer.id)).sort();
    if (audioIds.length !== 3) throw new Error(`expected 3 mics, saw ${audioIds.length}`);

    const director = directorSocket(origin);
    await director.request('join', { roomId: creds.roomId, role: 'host', hostKey: creds.hostKey });
    const armed = await director.request('arm', { peerId: cold.id });
    if (armed.error) throw new Error(armed.error);
    const cut = await director.request('cut', { peerId: cold.id });
    if (cut.error) throw new Error(`${cut.error} ${cut.retryAfterMs || ''}`);
    director.close();

    const after = await getJson(`${origin}/api/state`);
    if (after.programPeerId !== cold.id) throw new Error('program did not follow the cut');
    const audioAfter = after.guests.flatMap((guest) => guest.producers.filter((producer) => producer.source === 'audio').map((producer) => producer.id)).sort();
    if (audioIds.join() !== audioAfter.join()) throw new Error('a cut replaced the microphones');
    if (after.guests.some((guest) => guest.producers.some((producer) => producer.source === 'audio' && producer.paused))) {
      throw new Error('a cut paused a microphone');
    }
    const onAir = await waitFor(async () => {
      const role = await (cold.name === 'Camera C' ? guestC : cold.name === 'Camera B' ? guestB : guestA)
        .evaluate(() => document.body.dataset.role);
      return role === 'program' ? role : null;
    }, 'on-air tally');
    console.log(JSON.stringify({
      phase: 'switcher',
      program: after.programPeerId,
      warm: after.warmPeerId,
      onAir,
      coldCap: cold.bitrateCap,
      hotCap,
    }));
  } finally {
    await browser.close();
  }
} finally {
  await ui.stop();
}

const egressFileHolder = { path: '' };
const egress = startServer({ EGRESS_URL: `file:${path.join(os.tmpdir(), 'camdeck-smoke.flv')}` });
try {
  const origin = await egress.origin;
  const browser = await launchBrowser();
  try {
    const host = await browser.newPage();
    await host.setViewport({ width: 390, height: 844 });
    await host.goto(origin, { waitUntil: 'domcontentloaded' });
    await host.waitForFunction(() => document.documentElement.dataset.camdeck === 'host', poll);
    console.log('egress: page up');
    await host.click('#create');
    await host.waitForFunction(() => document.querySelector('#join-url')?.value.includes('/g/'), poll);
    console.log('egress: room created');
    await host.evaluate(() => {
      document.querySelector('#close-invite')?.click();
      document.querySelector('#invite')?.close();
    });
    const joinUrl = await host.evaluate(() => document.querySelector('#join-url').value);
    const guest = await browser.newPage();
    await guest.goto(joinUrl, { waitUntil: 'domcontentloaded' });
    await guest.waitForFunction(() => document.documentElement.dataset.camdeck === 'guest', poll);
    await guest.type('#name', 'Program');
    await guest.click('#start');
    await guest.waitForFunction(() => document.body.dataset.role === 'program', poll);
    console.log('egress: guest live');
    const prep = await getJson(`${origin}/api/state`);
    if (prep.egress?.phase !== 'prep' || prep.egress?.running) {
      throw new Error(`ffmpeg started before Record: ${JSON.stringify(prep.egress)}`);
    }
    console.log('egress: prep', prep.egress?.phase);
    await host.evaluate(() => document.querySelector('#all-cameras').click());
    await host.waitForFunction(() => document.querySelector('#all-cameras')?.getAttribute('aria-pressed') === 'true', poll);
    await host.evaluate(() => document.querySelector('#record').click());
    await host.waitForFunction(() => (document.querySelector('#record-state')?.textContent || '').startsWith('Recording'), poll);
    const recorded = await waitFor(async () => {
      const state = await getJson(`${origin}/api/state`);
      if (state.egress?.phase !== 'recording' || !state.egress?.running || !state.egress?.programPath) return null;
      return state;
    }, 'egress process', 20000);
    const egressFile = recorded.egress.programPath;
    egressFileHolder.path = egressFile;
    console.log('egress: recording', egressFile);
    const clockPath = path.join(path.dirname(egressFile), 'clock.json');
    const clock = JSON.parse(fs.readFileSync(clockPath, 'utf8'));
    const cameraFile = (clock.files || []).find((entry) => entry.kind === 'camera');
    if (!clock.t0 || !cameraFile || clock.files.some((entry) => typeof entry.offsetMs !== 'number')) {
      throw new Error(`clock is missing a shared t0: ${JSON.stringify(clock)}`);
    }
    const cameraPath = path.join(path.dirname(egressFile), cameraFile.file);
    await waitFor(async () => (fs.existsSync(cameraPath) && fs.statSync(cameraPath).size > 0 ? cameraPath : null), 'camera file', 15000);
    console.log('egress: clock', clock.t0, clock.files.map((entry) => entry.file));
    await waitFor(async () => {
      if (!fs.existsSync(egressFile) || fs.statSync(egressFile).size < 20000) return null;
      return fs.statSync(egressFile).size;
    }, 'egress bytes', 20000);
    await host.evaluate(() => document.querySelector('#record').click());
    await host.waitForFunction(() => document.querySelector('#record-state')?.textContent === 'Prep', poll);
    const stopped = await getJson(`${origin}/api/state`);
    if (stopped.egress?.running) throw new Error('Stop left ffmpeg running');
    if (stopped.egress?.phase !== 'prep') throw new Error(`expected prep, saw ${stopped.egress?.phase}`);
  } finally {
    await browser.close();
  }
} finally {
  await egress.stop();
}

const probe = await execFileAsync('ffprobe', [
  '-hide_banner', '-show_streams', '-of', 'compact', egressFileHolder.path,
], { encoding: 'utf8' });
if (!probe.stdout.includes('codec_name=h264')) throw new Error(`egress has no video\n${probe.stdout}`);
if (!probe.stdout.includes('codec_name=aac')) throw new Error(`egress has no audio\n${probe.stdout}`);
console.log(JSON.stringify({ phase: 'egress', bytes: fs.statSync(egressFileHolder.path).size, streams: 'h264+aac' }));
