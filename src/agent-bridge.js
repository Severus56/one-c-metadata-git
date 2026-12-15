'use strict';
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, randomBytes, timingSafeEqual } = require('node:crypto');

const safeError = error => String(error?.message || error).replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[скрыто]@');
async function startAgentBridge({ registry, workspaces, version, invoke, isTrusted, log = () => {} }) {
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${token}`);
  let disposed = false;
  const server = http.createServer(async (req, res) => {
    function send(code, value) { if (!res.destroyed) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); } }
    const auth = Buffer.from(req.headers.authorization || '');
    if (req.headers.origin || auth.length !== expected.length || !timingSafeEqual(auth, expected)) { send(403, { error: 'Доступ запрещён.' }); req.resume(); return; }
    if (!isTrusted() || disposed) { send(403, { error: 'Рабочая область не является доверенной.' }); req.resume(); return; }
    const address = server.address();
    if (req.headers.host !== `127.0.0.1:${address.port}`) { send(403, { error: 'Недопустимый Host.' }); req.resume(); return; }
    if (req.method === 'GET' && req.url === '/ping') { send(200, { ok: true, version }); return; }
    if (req.method !== 'POST' || req.url !== '/call' || !req.headers['content-type']?.startsWith('application/json')) { send(400, { error: 'Недопустимый запрос.' }); req.resume(); return; }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 256 * 1024) { if (!tooLarge) send(413, { error: 'Запрос слишком большой.' }); tooLarge = true; }
      else if (!tooLarge) chunks.push(chunk);
    });
    req.on('error', () => {});
    req.on('end', async () => {
      if (tooLarge) return;
      try {
        const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!request || typeof request.name !== 'string') throw new Error('Укажите имя инструмента.');
        log(`MCP: ${request.name}`);
        const result = await invoke(request.name, request.arguments);
        send(200, { result });
      } catch (error) { send(200, { error: safeError(error) }); }
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  server.on('error', error => log(`MCP: ${safeError(error)}`));
  const descriptor = { endpoint: `http://127.0.0.1:${server.address().port}`, token, workspaces, pid: process.pid, version };
  await fs.mkdir(registry, { recursive: true, mode: 0o700 });
  const file = path.join(registry, `${randomUUID()}.json`);
  try { await fs.writeFile(file, JSON.stringify(descriptor), { mode: 0o600, flag: 'wx' }); }
  catch (error) { server.close(); throw error; }
  return { file, descriptor, async dispose() {
    disposed = true;
    server.close();
    server.closeAllConnections();
    await fs.unlink(file).catch(error => { if (error.code !== 'ENOENT') log(error.message); });
  } };
}
module.exports = { startAgentBridge, safeError };
