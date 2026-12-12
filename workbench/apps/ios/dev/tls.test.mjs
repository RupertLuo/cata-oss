import test from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createFixtureServer } from './server.mjs';
import http from 'node:http';
import assert from 'node:assert/strict';

test('Swift HTTPS client rejects an untrusted certificate and works with its explicit test anchor', { timeout: 45000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cata-mobile-tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  const der = path.join(dir, 'cert.der');
  const config = path.join(dir, 'openssl.cnf');
  await writeFile(config, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=Cata TLS Test\n[ext]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n');
  execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1', '-config', config, '-keyout', key, '-out', cert], { stdio: 'ignore' });
  execFileSync('/usr/bin/openssl', ['x509', '-in', cert, '-outform', 'DER', '-out', der]);
  const password = randomBytes(24).toString('base64url');
  const server = createFixtureServer({ tls: { key: await readFile(key), cert: await readFile(cert) }, password });
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  t.after(() => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(resolve); }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve, reject) => {
    const child = spawn(fileURLToPath(new URL('../.build/debug/cata-mobile-check', import.meta.url)), [`https://127.0.0.1:${server.address().port}`], {
      stdio: 'inherit', env: { ...process.env, CATA_TEST_CA_PATH: der, CATA_TEST_PASSWORD: password }, signal: t.signal,
    });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`Swift TLS check exited ${code}`)));
  });
});

test('Swift never forwards the login body to an HTTP redirect target', { timeout: 15000 }, async t => {
  let redirected = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/unexpected') { redirected++; res.writeHead(500); res.end('{}'); }
    else { res.writeHead(307, { Location: '/unexpected' }); res.end('{}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await new Promise((resolve, reject) => {
    const child = spawn(fileURLToPath(new URL('../.build/debug/cata-mobile-check', import.meta.url)), [`http://127.0.0.1:${server.address().port}`], {
      stdio: 'inherit', env: { ...process.env, CATA_CHECK_REDIRECT_ONLY: '1' }, signal: t.signal,
    });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`Redirect check exited ${code}`)));
  });
  assert.equal(redirected, 0);
});
