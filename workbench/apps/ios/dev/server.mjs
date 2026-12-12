// Mobile API contract fixture. The default CLI is loopback-only. No production credentials, model
// calls, desktop data, or desktop capabilities are used by this process.
import http from 'node:http';
import https from 'node:https';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const MAX_FILE = 20 * 1024 * 1024;
const MAX_ACCOUNT_BYTES = 64 * 1024 * 1024;
const iso = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

export function createFixtureServer({ tls, password = 'cata-preview' } = {}) {
  const tokens = new Map();
  const owners = new Map();
  const timers = new Set();

  function owner(email) {
    if (!owners.has(email)) {
      const projectId = randomUUID();
      const account = { id: randomUUID(), email, name: email.startsWith('demo') ? 'Cata 体验者' : '第二位体验者' };
      const sample = Buffer.from('# 项目简报（接口样例）\n\n这是本地开发测试文件，不是模型生成的成果。\n');
      const file = { id: randomUUID(), name: '项目简报.md', mediaType: 'text/markdown', byteCount: sample.length, createdAt: iso() };
      const chat = {
        id: randomUUID(), revision: 1, title: '梳理新品发布的演示思路', projectId, updatedAt: iso(),
        messages: [
          { id: randomUUID(), role: 'user', text: '帮我把新品发布的思路整理成一份清晰的演示提纲。', files: [] },
          { id: randomUUID(), role: 'assistant', text: '**以下为界面测试样例，不是模型回复。**\n\n可以从这三个问题开始：\n\n**1. 为谁解决什么问题**\n先让听众理解产品的价值。\n\n**2. 产品如何带来改变**\n用一个具体场景串起核心体验。\n\n**3. 下一步如何行动**\n给出明确的试用或反馈入口。', files: [file] },
        ], turn: { id: randomUUID(), state: 'completed', detail: '接口样例 · 已完成' },
      };
      owners.set(email, {
        account,
        projects: [{ id: projectId, name: '新品发布', detail: '演示思路、产品资料与发布准备。示例项目。' },
          { id: randomUUID(), name: '每周研究', detail: '整理资料，记录判断，留下可追溯的结论。示例项目。' }],
        files: new Map([[file.id, { file, bytes: sample }]]),
        threads: new Map([[chat.id, chat]]), receipts: new Map(),
      });
    }
    return owners.get(email);
  }

  function respond(res, status, value, contentType = 'application/json') {
    res.writeHead(status, { 'Content-Type': contentType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(Buffer.isBuffer(value) ? value : JSON.stringify(value));
  }
  async function read(req, limit) {
    const chunks = [];
    let count = 0;
    for await (const chunk of req) {
      count += chunk.length;
      if (count > limit) throw fail(413, 'too_large', '文件或请求超过大小限制。');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  function parse(bytes) {
    try { return bytes.length ? JSON.parse(bytes) : {}; }
    catch { throw fail(400, 'invalid_json', '请求格式无效。'); }
  }
  function threadFor(state, id) {
    const thread = state.threads.get(id);
    if (!thread) throw fail(404, 'not_found', '未找到该对话。');
    return thread;
  }

  const handler = async (req, res) => {
    try {
      // Only native clients: never a CORS proxy or a desktop/cloud service.
      if (req.headers.origin) throw fail(403, 'origin_denied', '测试服务仅供原生客户端联调。');
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      if (!path.startsWith('/mobile/v1/')) throw fail(404, 'not_found', '未知接口。');
      if (path === '/mobile/v1/auth/login' && req.method === 'POST') {
        const { email, password: suppliedPassword } = parse(await read(req, 8192));
        if (!['demo@cata.test', 'second@cata.test'].includes(email) || suppliedPassword !== password) {
          throw fail(401, 'bad_credentials', '测试账号或密码不正确。');
        }
        const state = owner(email);
        const accessToken = randomUUID();
        const expires = Date.now() + 60 * 60 * 1000;
        tokens.set(accessToken, { state, expires });
        return respond(res, 200, { account: state.account, accessToken, expiresAt: new Date(expires).toISOString().replace(/\.\d{3}Z$/, 'Z') });
      }
      const token = req.headers.authorization?.replace(/^Bearer /, '');
      const entry = tokens.get(token);
      if (!entry || entry.expires < Date.now()) throw fail(401, 'unauthorized', '登录已过期，请重新登录。');
      const state = entry.state;
      if (path === '/mobile/v1/auth/logout' && req.method === 'POST') {
        tokens.delete(token);
        return respond(res, 200, { ok: true });
      }
      if (path === '/mobile/v1/account' && req.method === 'GET') return respond(res, 200, state.account);
      if (path === '/mobile/v1/projects' && req.method === 'GET') return respond(res, 200, { data: state.projects, nextCursor: null });
      if (path === '/mobile/v1/files' && req.method === 'GET') return respond(res, 200, { data: [...state.files.values()].map(x => x.file).reverse(), nextCursor: null });
      if (path === '/mobile/v1/threads' && req.method === 'GET') {
        const all = [...state.threads.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        const cursor = url.searchParams.get('cursor');
        const offset = cursor ? all.findIndex(x => x.id === cursor) + 1 : 0;
        if (cursor && offset === 0) throw fail(400, 'invalid_cursor', '分页位置已失效，请刷新。');
        const data = all.slice(offset, offset + 20);
        return respond(res, 200, { data, nextCursor: offset + 20 < all.length ? data.at(-1).id : null });
      }
      const threadRead = path.match(/^\/mobile\/v1\/threads\/([\w-]+)$/);
      if (threadRead && req.method === 'GET') return respond(res, 200, threadFor(state, threadRead[1]));
      const fileRead = path.match(/^\/mobile\/v1\/files\/([\w-]+)\/content$/);
      if (fileRead && req.method === 'GET') {
        const item = state.files.get(fileRead[1]);
        if (!item) throw fail(404, 'not_found', '未找到该文件。');
        return respond(res, 200, item.bytes, item.file.mediaType);
      }
      if (req.method !== 'POST') throw fail(404, 'not_found', '未知接口。');
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !/^[\w-]{1,160}$/.test(key)) throw fail(400, 'request_id_required', '请求缺少有效操作标识。');
      const bytes = await read(req, path === '/mobile/v1/files' ? MAX_FILE : 256 * 1024);
      const fingerprint = createHash('sha256').update(path).update('\0').update(req.headers['content-type'] ?? '')
        .update('\0').update(req.headers['x-cata-filename'] ?? '').update('\0').update(bytes).digest('hex');
      const prior = state.receipts.get(key);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw fail(409, 'idempotency_conflict', '操作标识已经用于不同请求。');
        return respond(res, prior.status, prior.result);
      }
      const commit = (status, result) => {
        state.receipts.set(key, { fingerprint, status, result: structuredClone(result) });
        respond(res, status, result);
      };
      if (path === '/mobile/v1/threads') {
        const { projectId = null } = parse(bytes);
        if (projectId !== null && !state.projects.some(x => x.id === projectId)) throw fail(404, 'not_found', '未找到该项目。');
        const chat = { id: randomUUID(), revision: 1, title: '新对话', projectId, updatedAt: iso(), messages: [], turn: null };
        state.threads.set(chat.id, chat);
        return commit(201, chat);
      }
      if (path === '/mobile/v1/files') {
        const total = [...state.files.values()].reduce((sum, x) => sum + x.bytes.length, 0);
        if (total + bytes.length > MAX_ACCOUNT_BYTES) throw fail(413, 'quota_exceeded', '测试文件总量超过 64 MB，请重启测试服务。');
        let name;
        try { name = decodeURIComponent(req.headers['x-cata-filename'] ?? 'file'); }
        catch { throw fail(400, 'invalid_filename', '文件名无效。'); }
        if (!name || name.length > 240 || /[\\/\x00-\x1f]/.test(name)) throw fail(400, 'invalid_filename', '文件名无效。');
        const file = { id: randomUUID(), name, mediaType: req.headers['content-type'] ?? 'application/octet-stream', byteCount: bytes.length, createdAt: iso() };
        state.files.set(file.id, { file, bytes });
        return commit(201, file);
      }
      const turnStart = path.match(/^\/mobile\/v1\/threads\/([\w-]+)\/turns$/);
      if (turnStart) {
        const chat = threadFor(state, turnStart[1]);
        if (chat.turn && ['queued', 'inProgress'].includes(chat.turn.state)) throw fail(409, 'turn_active', '此对话正在执行，请等待或停止。');
        const { text = '', fileIds = [] } = parse(bytes);
        if (typeof text !== 'string' || text.length > 64000 || !Array.isArray(fileIds) || fileIds.length > 8 || (!text.trim() && !fileIds.length)) {
          throw fail(400, 'invalid_input', '请填写消息或添加文件。');
        }
        const attachments = fileIds.map(id => {
          const item = state.files.get(id);
          if (!item) throw fail(404, 'not_found', '附件不存在或不属于当前账号。');
          return item.file;
        });
        chat.title = chat.messages.length ? chat.title : text.slice(0, 36) || '文件分析';
        chat.messages.push({ id: randomUUID(), role: 'user', text, files: attachments });
        const answer = { id: randomUUID(), role: 'assistant', text: '', files: [] };
        chat.messages.push(answer);
        chat.turn = { id: randomUUID(), state: 'inProgress', detail: '本地接口联调 · 模拟流式输出' };
        chat.revision++;
        chat.updatedAt = iso();
        const chunks = ['**这是本地联调的模拟回复。**\n\n', '客户端已成功发送消息', attachments.length ? `和 ${attachments.length} 个附件` : '', '，并正在读取同一对话的增量状态。\n\n', '正式的模型执行、账号接入和跨端同步，需要后续 Cata 云端服务实现。'];
        const turnId = chat.turn.id;
        const timer = setInterval(() => {
          if (chat.turn?.id !== turnId || chat.turn.state !== 'inProgress') { clearInterval(timer); timers.delete(timer); return; }
          answer.text += chunks.shift() ?? '';
          chat.revision++;
          chat.updatedAt = iso();
          if (!chunks.length) {
            chat.turn.state = 'completed';
            chat.turn.detail = '接口联调完成 · 未调用模型';
            clearInterval(timer); timers.delete(timer);
          }
        }, 350);
        timers.add(timer);
        return commit(202, chat);
      }
      const interrupt = path.match(/^\/mobile\/v1\/threads\/([\w-]+)\/turns\/([\w-]+)\/interrupt$/);
      if (interrupt) {
        const chat = threadFor(state, interrupt[1]);
        if (chat.turn?.id !== interrupt[2]) throw fail(409, 'turn_changed', '对话已进入另一轮，请刷新后重试。');
        if (['queued', 'inProgress'].includes(chat.turn.state)) {
          chat.turn.state = 'interrupted'; chat.turn.detail = '模拟任务已停止'; chat.revision++;
        }
        return commit(200, chat);
      }
      throw fail(404, 'not_found', '未知接口。');
    } catch (error) {
      if (!res.headersSent) respond(res, error.status ?? 500, { code: error.code ?? 'internal_error', message: error.status ? error.message : '测试服务内部错误。' });
      else res.destroy();
    }
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  server.on('close', () => { for (const timer of timers) clearInterval(timer); });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.CATA_MOBILE_FIXTURE_PORT ?? 8787);
  const server = createFixtureServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`Cata Mobile contract fixture: http://127.0.0.1:${server.address().port}`);
    console.log('Development only. Sample data and simulated replies. No model calls.');
    console.log('Login: demo@cata.test / cata-preview');
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close());
}
