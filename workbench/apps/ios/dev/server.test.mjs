import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createFixtureServer } from './server.mjs';

async function fixture(t) {
  const server = createFixtureServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}/mobile/v1/`;
  async function request(path, { token, body, key, headers = {}, ...options } = {}) {
    return fetch(base + path, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }),
        ...(key && { 'Idempotency-Key': key }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async function login(email = 'demo@cata.test') {
    return (await request('auth/login', { method: 'POST', body: { email, password: 'cata-preview' } })).json();
  }
  return { request, login };
}

test('requires authentication and denies browser origins', async t => {
  const { request } = await fixture(t);
  assert.equal((await request('threads')).status, 401);
  assert.equal((await request('auth/login', { method: 'POST', headers: { Origin: 'https://evil.example' }, body: {} })).status, 403);
});

test('idempotent create replays but refuses different intent', async t => {
  const { request, login } = await fixture(t);
  const { accessToken: token } = await login();
  const key = randomUUID();
  const first = await request('threads', { method: 'POST', token, key, body: {} });
  const replay = await request('threads', { method: 'POST', token, key, body: {} });
  assert.equal((await first.json()).id, (await replay.json()).id);
  assert.equal((await request('threads', { method: 'POST', token, key, body: { projectId: 'different' } })).status, 409);
});

test('rejects another account project, thread, file and attachment', async t => {
  const { request, login } = await fixture(t);
  const a = await login();
  const b = await login('second@cata.test');
  const { data: [chat] } = await (await request('threads', { token: a.accessToken })).json();
  const { data: [file] } = await (await request('files', { token: a.accessToken })).json();
  assert.equal((await request(`threads/${chat.id}`, { token: b.accessToken })).status, 404);
  assert.equal((await request(`files/${file.id}/content`, { token: b.accessToken })).status, 404);
  assert.equal((await request('threads', { method: 'POST', token: b.accessToken, key: randomUUID(), body: { projectId: chat.projectId } })).status, 404);
  const own = await (await request('threads', { method: 'POST', token: b.accessToken, key: randomUUID(), body: {} })).json();
  assert.equal((await request(`threads/${own.id}/turns`, { method: 'POST', token: b.accessToken, key: randomUUID(), body: { text: 'test', fileIds: [file.id] } })).status, 404);
});

test('rejects empty input, simultaneous turns, and stale cancellation', async t => {
  const { request, login } = await fixture(t);
  const { accessToken: token } = await login();
  const chat = await (await request('threads', { method: 'POST', token, key: randomUUID(), body: {} })).json();
  const turnPath = `threads/${chat.id}/turns`;
  assert.equal((await request(turnPath, { method: 'POST', token, key: randomUUID(), body: { text: ' ' } })).status, 400);
  assert.equal((await request(turnPath, { method: 'POST', token, key: randomUUID(), body: { text: 'first' } })).status, 202);
  assert.equal((await request(turnPath, { method: 'POST', token, key: randomUUID(), body: { text: 'second' } })).status, 409);
  assert.equal((await request(`${turnPath}/wrong-turn/interrupt`, { method: 'POST', token, key: randomUUID() })).status, 409);
});

test('logout revokes session; a new login cannot resurrect old bearer', async t => {
  const { request, login } = await fixture(t);
  const { accessToken: token } = await login();
  assert.equal((await request('auth/logout', { method: 'POST', token })).status, 200);
  await login();
  assert.equal((await request('account', { token })).status, 401);
});

test('pagination is bounded and invalid cursors fail visibly', async t => {
  const { request, login } = await fixture(t);
  const { accessToken: token } = await login();
  for (let i = 0; i < 23; i++) await request('threads', { method: 'POST', token, key: randomUUID(), body: {} });
  const first = await (await request('threads', { token })).json();
  const second = await (await request(`threads?cursor=${first.nextCursor}`, { token })).json();
  assert.equal(first.data.length, 20);
  assert.equal(second.data.length, 4);
  assert.equal(new Set([...first.data, ...second.data].map(x => x.id)).size, 24);
  assert.equal((await request('threads?cursor=missing', { token })).status, 400);
});
