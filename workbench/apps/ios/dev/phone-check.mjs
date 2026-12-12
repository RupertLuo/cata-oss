import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request } from 'node:https';
import { readFile } from 'node:fs/promises';
import { X509Certificate } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startPhoneFixture, isPrivateIPv4 } from './phone-server.mjs';

for (const value of ['0.0.0.0', '127.0.0.1', '8.8.8.8', '172.32.0.1', '10.1.1.999', '::1']) assert.equal(isPrivateIPv4(value), false);
const fixture = await startPhoneFixture(process.env.CATA_MOBILE_LAN_IP, { port: 0 });
try {
  const ca = await readFile(fixture.certificate);
  const certificate = new X509Certificate(ca);
  assert.equal(certificate.checkIP('127.0.0.1'), undefined, 'certificate must not authorize a different host');
  assert.equal(certificate.checkIP(process.env.CATA_MOBILE_LAN_IP), process.env.CATA_MOBILE_LAN_IP);
  const pem = certificate.toString();
  const status = await new Promise((resolve, reject) => {
    const req = request(fixture.url + '/mobile/v1/auth/login', { method: 'POST', ca: pem, timeout: 10000, headers: { 'Content-Type': 'application/json' } }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Private-network HTTPS request timed out. Check Local Network permission, firewall, and VPN routing.')));
    req.end(JSON.stringify({ email: 'demo@cata.test', password: 'cata-preview' }));
  });
  assert.equal(status, 401, 'public fixture password must not work on the LAN listener');
  const binary = fileURLToPath(new URL('../.build/debug/cata-mobile-check', import.meta.url));
  await new Promise((resolve, reject) => {
    const child = spawn(binary, [fixture.url], { stdio: 'inherit', env: { ...process.env, CATA_TEST_CA_PATH: fixture.certificate, CATA_TEST_PASSWORD: fixture.password } });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`Swift HTTPS check exited ${code}`)));
  });
  console.log('PASS: private interface, explicit certificate trust, hostname scope, random LAN password, and real Swift HTTPS client flow');
} finally {
  await new Promise(resolve => { fixture.server.close(resolve); fixture.server.closeAllConnections(); });
}
