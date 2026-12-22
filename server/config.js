import os from 'node:os';
import { mediaCodecs } from './codecs.js';

export function detectLanIp() {
  const found = [];
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    if (name.startsWith('docker') || name.startsWith('br-') || name.startsWith('veth')) continue;
    for (const entry of entries || []) {
      const v4 = entry.family === 'IPv4' || entry.family === 4;
      if (!v4 || entry.internal) continue;
      found.push(entry.address);
    }
  }
  return found[0] || '127.0.0.1';
}

export function loadConfig() {
  const announcedIp = (process.env.ANNOUNCED_IP || detectLanIp()).trim();
  const min = Number(process.env.RTC_MIN_PORT || 40000);
  const max = Number(process.env.RTC_MAX_PORT || 40199);
  if (!Number.isInteger(min) || !Number.isInteger(max) || max - min < 3) {
    throw new Error('RTC_MIN_PORT and RTC_MAX_PORT must be an integer range of at least 4 ports');
  }
  const egressUrl = (process.env.EGRESS_URL || '').trim();
  return {
    announcedIp,
    port: Number(process.env.PORT || 4443),
    rtcPortRange: { min, max },
    mediaCodecs,
    egressUrl,
  };
}

export function listenInfos(announcedIp, range) {
  const mid = range.min + Math.floor((range.max - range.min) / 2);
  const common = {
    ip: '0.0.0.0',
    announcedAddress: announcedIp,
    exposeInternalIp: announcedIp !== '127.0.0.1',
  };
  return [
    { ...common, protocol: 'udp', portRange: { min: range.min, max: mid } },
    { ...common, protocol: 'tcp', portRange: { min: mid + 1, max: range.max } },
  ];
}
