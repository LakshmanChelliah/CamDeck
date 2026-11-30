import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { consumerSdp, primaryMime } from './sdp.js';

export function shouldStartFfmpeg({ recording, videoProducerId }) {
  return Boolean(recording && videoProducerId);
}

export function cameraFileName(index, name) {
  const slug = String(name || 'camera')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'camera';
  return `cam-${index}-${slug}.flv`;
}

export function syncMark({ t0, offsetMs }) {
  return `t0=${t0};offsetMs=${offsetMs}`;
}

export function egressAction(prev, next) {
  if (!next.videoProducerId) return 'idle';
  const audioKey = next.audioProducerIds.join(',');
  if (!prev?.running) return 'start';
  if (prev.audioKey !== audioKey || prev.videoCodec !== next.videoCodec) return 'restart';
  if (prev.videoProducerId !== next.videoProducerId) return 'swap';
  return 'keep';
}

function outputKind(url) {
  if (url.startsWith('file:')) return 'file';
  if (url.startsWith('rtmp://') || url.startsWith('rtmps://')) return 'rtmp';
  return null;
}

function fileTarget(url) {
  const raw = url.startsWith('file://') ? url.slice('file://'.length) : url.slice('file:'.length);
  if (!raw.startsWith('/')) throw new Error('file egress path must be absolute');
  return raw;
}

function outputArgs(url) {
  if (url.startsWith('file:')) return ['-f', 'flv', fileTarget(url)];
  return ['-f', 'flv', url];
}

function scrub(text, url) {
  if (!url) return text;
  return text.split(url).join('[egress-url]');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function udpBusy(port) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', () => resolve(true));
    socket.bind(port, '127.0.0.1', () => {
      socket.close(() => resolve(false));
    });
  });
}

async function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      const { port } = socket.address();
      socket.close(() => resolve(port));
    });
  });
}

async function waitUntilBusy(port, ffmpeg, readStderr) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (ffmpeg.exitCode !== null) {
      throw new Error(`ffmpeg exited before it listened: ${readStderr()}`);
    }
    if (await udpBusy(port)) return;
    await delay(40);
  }
  throw new Error(`ffmpeg did not listen on ${port}: ${readStderr()}`);
}

export function createEgress({ router, getProducer, url = '' }) {
  const kind = url ? outputKind(url) : null;
  const enabled = Boolean(kind);
  if (url && !kind) {
    console.warn('[camdeck] EGRESS_URL ignored; use file:/absolute/path.flv or rtmp://host/app/key');
  }

  let stopped = false;
  let recording = false;
  let allCameras = false;
  let sessionDir = null;
  let programPath = null;
  let t0 = null;
  let t0Ms = 0;
  let programOffsetMs = null;
  const cameraRuns = new Map();
  const finishedCameras = [];
  let camIndex = 0;
  let chain = Promise.resolve();
  let current = null;
  let ffmpeg = null;
  let stderr = '';
  let restarts = 0;
  let swaps = 0;
  let lastAction = 'idle';
  let error = null;
  let tmpDir = null;
  let videoTransport = null;
  let videoConsumer = null;
  const audioLegs = [];

  function status() {
    return {
      enabled,
      phase: recording ? 'recording' : 'prep',
      allCameras,
      running: Boolean(ffmpeg && ffmpeg.exitCode === null && !ffmpeg.killed),
      restarts,
      swaps,
      lastAction,
      error,
      output: programPath ? 'file' : (enabled ? kind : null),
      programPath,
      clockPath: sessionDir ? path.join(sessionDir, 'clock.json') : null,
      t0,
    };
  }

  function readStderr() {
    return scrub(stderr.trim().slice(-500), url);
  }

  async function closeLeg(leg) {
    try { leg.consumer?.close(); } catch { /* already closed */ }
    try { leg.transport?.close(); } catch { /* already closed */ }
  }

  async function stopFfmpeg() {
    const proc = ffmpeg;
    ffmpeg = null;
    videoConsumer = null;
    if (videoTransport) {
      try { videoTransport.close(); } catch { /* already closed */ }
      videoTransport = null;
    }
    while (audioLegs.length) await closeLeg(audioLegs.pop());
    if (proc && proc.exitCode === null) {
      proc.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => proc.once('exit', resolve)),
        delay(1000).then(() => { if (proc.exitCode === null) proc.kill('SIGKILL'); }),
      ]);
    }
    current = null;
  }

  async function consumeOn(transport, producer) {
    const consumer = await transport.consume({
      producerId: producer.id,
      rtpCapabilities: router.rtpCapabilities,
      paused: false,
    });
    if (consumer.kind === 'video') {
      try { await consumer.requestKeyFrame(); } catch { /* keyframe is best-effort */ }
    }
    return consumer;
  }

  async function makeLeg(producer) {
    const port = await freeUdpPort();
    const transport = await router.createPlainTransport({
      listenInfo: { protocol: 'udp', ip: '127.0.0.1' },
      rtcpMux: true,
      comedia: false,
      enableBwe: false,
      initialAvailableOutgoingBitrate: 2_500_000,
    });
    await transport.connect({ ip: '127.0.0.1', port });
    const consumer = await consumeOn(transport, producer);
    return { port, transport, consumer, producerId: producer.id };
  }

  function ffmpegArgs(videoPath, audioPaths, outputPath, offsetMs) {
    const args = ['-y', '-loglevel', 'warning', '-nostdin'];
    const pushInput = (sdpPath) => {
      args.push(
        '-analyzeduration', '500000',
        '-probesize', '500000',
        '-protocol_whitelist', 'file,udp,rtp',
        '-f', 'sdp',
        '-i', sdpPath,
      );
    };
    pushInput(videoPath);
    for (const audioPath of audioPaths) pushInput(audioPath);
    if (audioPaths.length === 1) {
      args.push('-map', '0:v:0', '-map', '1:a:0');
    } else if (audioPaths.length > 1) {
      const pads = audioPaths.map((_, index) => `[${index + 1}:a]`).join('');
      args.push(
        '-filter_complex',
        `${pads}amix=inputs=${audioPaths.length}:duration=longest:dropout_transition=0[a]`,
        '-map', '0:v:0',
        '-map', '[a]',
      );
    } else {
      args.push('-map', '0:v:0');
    }
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-threads', '1', '-pix_fmt', 'yuv420p', '-g', '48');
    if (audioPaths.length) args.push('-c:a', 'aac', '-b:a', '128k', '-ar', '48000');
    if (t0) args.push('-metadata', `comment=${syncMark({ t0, offsetMs })}`);
    args.push('-f', 'flv', outputPath);
    return args;
  }

  async function startPipeline(plan) {
    const videoProducer = getProducer(plan.videoProducerId);
    if (!videoProducer) throw new Error('program producer is gone');
    tmpDir = tmpDir || await fs.mkdtemp(path.join(os.tmpdir(), 'camdeck-egress-'));
    const video = await makeLeg(videoProducer);
    videoTransport = video.transport;
    videoConsumer = video.consumer;
    const audios = [];
    for (const producerId of plan.audioProducerIds) {
      const producer = getProducer(producerId);
      if (!producer) continue;
      const leg = await makeLeg(producer);
      audioLegs.push(leg);
      audios.push(leg);
    }
    const videoPath = path.join(tmpDir, 'video.sdp');
    await fs.writeFile(videoPath, consumerSdp(video.consumer, video.port));
    const audioPaths = [];
    for (let index = 0; index < audios.length; index += 1) {
      const audioPath = path.join(tmpDir, `audio-${index}.sdp`);
      await fs.writeFile(audioPath, consumerSdp(audios[index].consumer, audios[index].port));
      audioPaths.push(audioPath);
    }
    stderr = '';
    const offsetMs = Math.max(0, Date.now() - t0Ms);
    programOffsetMs = offsetMs;
    const proc = spawn('ffmpeg', ffmpegArgs(videoPath, audioPaths, programPath, offsetMs), { stdio: ['ignore', 'ignore', 'pipe'] });
    ffmpeg = proc;
    proc.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    proc.on('exit', (code) => {
      if (ffmpeg === proc && code && !stopped) {
        error = readStderr() || `ffmpeg exited ${code}`;
        console.warn('[camdeck] egress stopped:', error);
      }
    });
    await waitUntilBusy(video.port, proc, readStderr);
    current = {
      running: true,
      videoProducerId: plan.videoProducerId,
      videoCodec: plan.videoCodec,
      audioKey: plan.audioProducerIds.join(','),
    };
    error = null;
    await writeClock();
  }

  async function writeClock() {
    if (!sessionDir || !t0) return;
    const files = [];
    if (programOffsetMs != null) {
      files.push({ file: 'program.flv', kind: 'program', offsetMs: programOffsetMs });
    }
    const cameras = [...cameraRuns.values(), ...finishedCameras];
    for (const run of cameras) {
      files.push({
        file: run.file,
        kind: 'camera',
        name: run.name,
        peerId: run.peerId,
        offsetMs: run.offsetMs,
      });
    }
    const body = `${JSON.stringify({ t0, t0Ms, files }, null, 2)}\n`;
    await fs.writeFile(path.join(sessionDir, 'clock.json'), body);
  }

  async function stopCameraRun(run) {
    const proc = run.proc;
    run.proc = null;
    if (proc && proc.exitCode === null) {
      proc.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => proc.once('exit', resolve)),
        delay(1000).then(() => { if (proc.exitCode === null) proc.kill('SIGKILL'); }),
      ]);
    }
    while (run.legs.length) await closeLeg(run.legs.pop());
  }

  async function stopAllCameras() {
    for (const run of cameraRuns.values()) {
      finishedCameras.push(run);
      await stopCameraRun(run);
    }
    cameraRuns.clear();
  }

  async function startCamera(camera) {
    const picture = getProducer(camera.programProducerId);
    const audio = getProducer(camera.audioProducerId);
    if (!picture || !audio || !sessionDir) return;
    tmpDir = tmpDir || await fs.mkdtemp(path.join(os.tmpdir(), 'camdeck-egress-'));
    camIndex += 1;
    const file = cameraFileName(camIndex, camera.name);
    const offsetMs = Math.max(0, Date.now() - t0Ms);
    const video = await makeLeg(picture);
    const mic = await makeLeg(audio);
    const videoSdp = path.join(tmpDir, `cam-${camIndex}-video.sdp`);
    const audioSdp = path.join(tmpDir, `cam-${camIndex}-audio.sdp`);
    await fs.writeFile(videoSdp, consumerSdp(video.consumer, video.port));
    await fs.writeFile(audioSdp, consumerSdp(mic.consumer, mic.port));
    const outputPath = path.join(sessionDir, file);
    let camStderr = '';
    const proc = spawn('ffmpeg', ffmpegArgs(videoSdp, [audioSdp], outputPath, offsetMs), { stdio: ['ignore', 'ignore', 'pipe'] });
    proc.stderr.on('data', (chunk) => {
      camStderr = (camStderr + chunk.toString()).slice(-1500);
    });
    proc.on('exit', (code) => {
      if (code) console.warn('[camdeck] camera ffmpeg', file, code, camStderr);
    });
    const run = {
      peerId: camera.peerId,
      name: camera.name,
      file,
      offsetMs,
      proc,
      legs: [video, mic],
    };
    cameraRuns.set(camera.peerId, run);
    try {
      await waitUntilBusy(video.port, proc, () => camStderr);
    } catch (err) {
      cameraRuns.delete(camera.peerId);
      await stopCameraRun(run);
      throw err;
    }
    if (/error|invalid|failed/i.test(camStderr)) {
      console.warn('[camdeck] camera ffmpeg', file, camStderr.slice(-400));
    }
  }

  async function syncCamerasNow(list) {
    if (stopped || !recording || !sessionDir) return;
    if (!allCameras) {
      if (cameraRuns.size) {
        await stopAllCameras();
        await writeClock();
      }
      return;
    }
    const wanted = new Set((list || []).map((camera) => camera.peerId));
    for (const [peerId, run] of [...cameraRuns]) {
      if (wanted.has(peerId)) continue;
      cameraRuns.delete(peerId);
      finishedCameras.push(run);
      await stopCameraRun(run);
    }
    for (const camera of list || []) {
      if (cameraRuns.has(camera.peerId)) continue;
      if (!camera.programProducerId || !camera.audioProducerId) continue;
      await startCamera(camera);
    }
    await writeClock();
  }

  async function swapVideo(plan) {
    const producer = getProducer(plan.videoProducerId);
    if (!producer || !videoTransport) throw new Error('cannot swap program video');
    if (videoConsumer && !videoConsumer.closed) videoConsumer.close();
    videoConsumer = await consumeOn(videoTransport, producer);
    current = { ...current, videoProducerId: plan.videoProducerId, videoCodec: plan.videoCodec };
    swaps += 1;
  }

  async function syncNow(plan) {
    if (stopped || !recording) {
      if (!recording) lastAction = 'prep';
      return;
    }
    const action = egressAction(current, plan);
    lastAction = action;
    if (action === 'keep') return;
    if (action === 'idle') {
      await stopFfmpeg();
      return;
    }
    if (action === 'swap') {
      try {
        await swapVideo(plan);
        return;
      } catch (err) {
        error = err.message;
        console.warn('[camdeck] egress swap failed, restarting:', err.message);
        lastAction = 'restart';
      }
    }
    await stopFfmpeg();
    if (stopped || !recording || !shouldStartFfmpeg({ recording, videoProducerId: plan.videoProducerId })) return;
    await startPipeline(plan);
    restarts += 1;
    lastAction = action === 'swap' ? 'restart' : action;
  }

  function sync(plan) {
    if (stopped) return Promise.resolve(status());
    chain = chain.then(() => syncNow(plan)).catch((err) => {
      error = scrub(err.message || String(err), url);
      console.warn('[camdeck] egress:', error);
    });
    return chain.then(() => status());
  }

  function recordRoot() {
    if (url && url.startsWith('file:')) {
      const target = fileTarget(url);
      const parent = target.endsWith('.flv') ? path.dirname(target) : target;
      return path.join(parent, 'camdeck');
    }
    return path.join(os.tmpdir(), 'camdeck');
  }

  async function openSession() {
    const nowMs = Date.now();
    t0Ms = nowMs;
    t0 = new Date(nowMs).toISOString();
    programOffsetMs = null;
    cameraRuns.clear();
    finishedCameras.length = 0;
    camIndex = 0;
    const stamp = t0.replace(/[-:.]/g, '');
    sessionDir = path.join(recordRoot(), stamp);
    await fs.mkdir(sessionDir, { recursive: true });
    programPath = path.join(sessionDir, 'program.flv');
    await writeClock();
  }

  function begin() {
    if (stopped || recording) return Promise.resolve(status());
    recording = true;
    chain = chain.then(async () => {
      await openSession();
    }).catch((err) => {
      error = scrub(err.message || String(err), url);
      console.warn('[camdeck] record:', error);
    });
    return chain.then(() => status());
  }

  function end() {
    if (stopped || !recording) return Promise.resolve(status());
    recording = false;
    chain = chain.then(async () => {
      await stopAllCameras();
      await stopFfmpeg();
      lastAction = 'prep';
      await writeClock();
    }).catch((err) => {
      error = scrub(err.message || String(err), url);
      console.warn('[camdeck] record:', error);
    });
    return chain.then(() => status());
  }

  async function stop() {
    stopped = true;
    await chain.catch(() => {});
    await stopAllCameras();
    await stopFfmpeg();
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      tmpDir = null;
    }
  }

  function setAllCameras(enabled) {
    allCameras = Boolean(enabled);
    return Promise.resolve(status());
  }

  function syncCameras(cameras) {
    if (stopped || !recording) return Promise.resolve(status());
    chain = chain.then(() => syncCamerasNow(cameras)).catch((err) => {
      error = scrub(err.message || String(err), url);
      console.warn('[camdeck] cameras:', error);
    });
    return chain.then(() => status());
  }

  return { sync, syncCameras, setAllCameras, begin, end, status, stop };
}
