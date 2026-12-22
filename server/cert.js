import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function sanList(ips) {
  const names = ['DNS:localhost', 'IP:127.0.0.1'];
  for (const ip of ips) {
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) names.push(`IP:${ip}`);
    else if (/^[A-Za-z0-9.-]+$/.test(ip)) names.push(`DNS:${ip}`);
  }
  return [...new Set(names)].join(',');
}

export async function ensureCert(dir, ips) {
  await fs.mkdir(dir, { recursive: true });
  const certPath = path.join(dir, 'cert.pem');
  const keyPath = path.join(dir, 'key.pem');
  const markerPath = path.join(dir, 'san.txt');
  const san = sanList(ips);
  const existing = await fs.readFile(markerPath, 'utf8').catch(() => '');
  const certReady = await fs.access(certPath).then(() => true, () => false);
  const keyReady = await fs.access(keyPath).then(() => true, () => false);
  if (existing.trim() === san && certReady && keyReady) {
    return { cert: await fs.readFile(certPath), key: await fs.readFile(keyPath) };
  }
  await execFileAsync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '365', '-nodes',
    '-keyout', keyPath,
    '-out', certPath,
    '-subj', '/CN=camdeck',
    '-addext', `subjectAltName=${san}`,
  ]);
  await fs.writeFile(markerPath, san);
  return { cert: await fs.readFile(certPath), key: await fs.readFile(keyPath) };
}
