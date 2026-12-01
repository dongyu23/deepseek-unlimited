// 无头 Chrome 体检：长文本粘贴是否重复、PDF 是否按官网流程上传并进入对话。
// 用法: node tools/headless-pdf-probe.mjs [paste|pdf|all]
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const USER_JS = path.join(ROOT, 'deepseek-unlimited.user.js');
const MODE = process.argv[2] || 'all';
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PAGE = 'https://cdn.deepseek.com/chat-demo/';
const LONG_TEXT = '粘贴复用探针。'.repeat(400); // > 2000 字符，触发 .txt 转换
const REAL_PASTE = process.env.REPRO_SYNTHETIC_PASTE !== '1';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcp-pdf-probe-'));
const keyFile = path.join(tmp, 'key.pem');
const certFile = path.join(tmp, 'cert.pem');
const certGen = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
if (certGen.status !== 0) throw new Error('openssl cert generation failed');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sse = (obj) => 'data: ' + JSON.stringify(obj) + '\n\n';
const captured = { messages: [], files: [], ocr: [] };

const server = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) { res.writeHead(404); res.end(); return; }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body = null;
  try { body = JSON.parse(raw); } catch {}
  captured.messages.push({ bytes: Buffer.byteLength(raw), body });
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.write(sse({ type: 'message_start', message: { id: 'msg_probe', type: 'message', role: 'assistant', model: 'fixture-model', content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 0 } } }));
  await sleep(30);
  res.write(sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
  res.write(sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '探针回答。' } }));
  res.write(sse({ type: 'content_block_stop', index: 0 }));
  res.write(sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }));
  res.write(sse({ type: 'message_stop' }));
  res.end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const endpoint = `https://127.0.0.1:${server.address().port}/v1`;

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method) {
      for (const fn of listeners.get(msg.method) || []) fn(msg.params);
    }
  });
  const ready = new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
  return {
    ready,
    on(method, fn) { if (!listeners.has(method)) listeners.set(method, []); listeners.get(method).push(fn); },
    send(method, params = {}) { return new Promise((resolve, reject) => { const mid = ++id; pending.set(mid, { resolve, reject }); ws.send(JSON.stringify({ id: mid, method, params })); }); },
    close() { ws.close(); }
  };
}

async function runOne(kind) {
  captured.messages.length = 0; captured.files.length = 0; captured.ocr.length = 0;
  const profile = path.join(tmp, `profile-${kind}`);
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--ignore-certificate-errors', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1400,700', '--lang=zh-CN', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  chrome.stderr.on('data', (d) => { stderr += d; });
  const port = await (async () => {
    const f = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100; i++) {
      if (fs.existsSync(f)) { const [p] = fs.readFileSync(f, 'utf8').split('\n'); if (p) return Number(p); }
      await sleep(100);
    }
    throw new Error('DevTools port not found\n' + stderr);
  })();
  const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const c = cdp(tab.webSocketDebuggerUrl);
  await c.ready;
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Network.enable');
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 700, deviceScaleFactor: 1, mobile: false });

  // 拦截官网上传与 OCR；记录 multipart，返回固定 file_id / OCR 文本
  await c.send('Fetch.enable', { patterns: [
    { urlPattern: 'https://api.deepseek.com/anthropic/v1/files', requestStage: 'Request' },
    { urlPattern: 'https://api.deepseek.com/v1/tools/ocr', requestStage: 'Request' }
  ] });
  c.on('Fetch.requestPaused', async (p) => {
    const url = p.request.url;
    if (url.includes('/anthropic/v1/files')) {
      if (p.request.method === 'OPTIONS') {
        await c.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 204, responseHeaders: [
          { name: 'Access-Control-Allow-Origin', value: '*' },
          { name: 'Access-Control-Allow-Methods', value: 'POST, OPTIONS' },
          { name: 'Access-Control-Allow-Headers', value: '*' },
          { name: 'Access-Control-Allow-Private-Network', value: 'true' }
        ] });
        return;
      }
      captured.files.push({ url, method: p.request.method, postData: p.request.postData || '' });
      const body = Buffer.from(JSON.stringify({ id: 'file-probe-pdf', type: 'file', size_bytes: 1234, created_at: new Date().toISOString(), filename: 'probe.pdf', mime_type: 'application/pdf' })).toString('base64');
      await c.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }], body });
      return;
    }
    if (url.includes('/v1/tools/ocr')) {
      if (p.request.method === 'OPTIONS') {
        await c.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 204, responseHeaders: [
          { name: 'Access-Control-Allow-Origin', value: '*' },
          { name: 'Access-Control-Allow-Methods', value: 'POST, OPTIONS' },
          { name: 'Access-Control-Allow-Headers', value: '*' },
          { name: 'Access-Control-Allow-Private-Network', value: 'true' }
        ] });
        return;
      }
      captured.ocr.push({ url, method: p.request.method, postData: p.request.postData || '' });
      const body = Buffer.from(JSON.stringify({ id: 'ocr-probe', object: 'ocr.result', created: Math.floor(Date.now() / 1000), purpose: 'rich_layout_recognition', page_count: 1, pages: [{ index: 0, text: 'PDF_OCR_PROBE_TEXT 马特乌斯 莫塔 安养FC', finish_reason: 'stop' }], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } })).toString('base64');
      await c.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }], body });
      return;
    }
    await c.send('Fetch.continueRequest', { requestId: p.requestId });
  });

  await c.send('Page.navigate', { url: PAGE });
  await sleep(2500);
  const field = (k) => 'dcp_store_' + encodeURIComponent('dcp_config_v1:field:' + k);
  await c.send('Runtime.evaluate', { expression: `(() => {
    localStorage.setItem('chat-demo:api-key', JSON.stringify('sk-headless-test'));
    localStorage.setItem('chat-demo:locale', JSON.stringify('zh-CN'));
    const rec = (v) => JSON.stringify({ value: v, revision: 1, writer: 'seed', updatedAt: Date.now() });
    localStorage.setItem(${JSON.stringify(field('demoCustom'))}, rec(true));
    localStorage.setItem(${JSON.stringify(field('demoEndpoint'))}, rec(${JSON.stringify(endpoint)}));
    localStorage.setItem(${JSON.stringify(field('demoModel'))}, rec('fixture-model'));
    localStorage.setItem(${JSON.stringify(field('demoTitleSource'))}, rec('off'));
    localStorage.setItem(${JSON.stringify(field('demoToolMode'))}, rec('searchapi'));
    return true;
  })()`, returnByValue: true });
  const userJs = fs.readFileSync(USER_JS, 'utf8').replace('var DCP = {', 'var DCP = window.DCP = {');
  const legacyJs = userJs
    .replace(/if \(typeof window !== 'undefined' && window\.__DCP_SINGLETON__\) return;/, '')
    .replace(/if \(typeof window !== 'undefined'\) window\.__DCP_SINGLETON__ = true;/, '')
    .replace('if (e.defaultPrevented) return;', '')
    .replace('e.stopImmediatePropagation();', '');
  if (process.env.REPRO_LEGACY_DOUBLE_INJECT === '1' && process.env.REPRO_LEGACY_FIRST === '1') {
    await c.send('Page.addScriptToEvaluateOnNewDocument', { source: legacyJs });
  }
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: userJs });
  if (process.env.REPRO_DOUBLE_INJECT === '1') await c.send('Page.addScriptToEvaluateOnNewDocument', { source: userJs });
  if (process.env.REPRO_LEGACY_DOUBLE_INJECT === '1' && process.env.REPRO_LEGACY_FIRST !== '1') {
    await c.send('Page.addScriptToEvaluateOnNewDocument', { source: legacyJs });
  }
  await c.send('Page.navigate', { url: PAGE });
  await sleep(3500);
  await c.send('Runtime.evaluate', { expression: `DCP.config.set('demoKey','test-key'); true`, returnByValue: true });

  let action = null;
  if (kind === 'paste') {
    if (REAL_PASTE) {
      await c.send('Browser.grantPermissions', { origin: 'https://cdn.deepseek.com', permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
      await c.send('Page.bringToFront');
      action = await c.send('Runtime.evaluate', { expression: `(async () => {
        const ta = document.querySelector('textarea:not([aria-label="编辑消息"]):not([aria-label="Edit message"])');
        if (!ta) return { ok: false, reason: 'textarea missing' };
        await navigator.clipboard.writeText(${JSON.stringify(LONG_TEXT)});
        ta.focus();
        return JSON.stringify({ ok: true, realPaste: true, textLength: ${LONG_TEXT.length} });
      })()`, awaitPromise: true, returnByValue: true });
      await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'v', code: 'KeyV', modifiers: 4, windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, commands: ['paste'] });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'v', code: 'KeyV', modifiers: 4, windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86 });
    } else {
      action = await c.send('Runtime.evaluate', { expression: `(() => {
        const ta = document.querySelector('textarea:not([aria-label="编辑消息"]):not([aria-label="Edit message"])');
        if (!ta) return { ok: false, reason: 'textarea missing' };
        ta.focus();
        const dt = new DataTransfer();
        dt.setData('text/plain', ${JSON.stringify(LONG_TEXT)});
        const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        ta.dispatchEvent(ev);
        return { ok: true, defaultPrevented: ev.defaultPrevented, textLength: ${LONG_TEXT.length} };
      })()`, returnByValue: true });
    }
    await sleep(1200);
  } else {
    action = await c.send('Runtime.evaluate', { expression: `(() => {
      const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
      const input = inputs.find(function (i) { return /\\.pdf/i.test(i.accept || ''); }) || inputs[0];
      if (!input) return { ok: false, reason: 'file input missing' };
      const pdf = '%PDF-1.4\\n1 0 obj\\n<< /Type /Catalog >>\\nendobj\\ntrailer\\n<< /Root 1 0 R >>\\n%%EOF';
      const file = new File([pdf], 'probe.pdf', { type: 'application/pdf' });
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, name: file.name, size: file.size, accept: input.accept.slice(0, 120) };
    })()`, returnByValue: true });
    await sleep(1200);
    await c.send('Runtime.evaluate', { expression: `(() => { const ta = document.querySelector('textarea:not([aria-label="编辑消息"]):not([aria-label="Edit message"])'); if (ta) { ta.focus(); } return true; })()`, returnByValue: true });
    await c.send('Input.insertText', { text: '请总结这份 PDF。' });
    await sleep(200);
    await c.send('Runtime.evaluate', { expression: `(() => { const b = document.querySelector('[class*="sendButton-"]'); if (b) b.click(); return !!b; })()`, returnByValue: true });
    await sleep(1500);
  }

  const state = await c.send('Runtime.evaluate', { expression: `(() => {
    const ta = document.querySelector('textarea:not([aria-label="编辑消息"]):not([aria-label="Edit message"])');
    const cards = Array.from(document.querySelectorAll('[class*="card-"][title], [data-file-card]')).map(function (el) { return { title: el.getAttribute('title'), text: el.textContent.slice(0, 160) }; });
    const DCP = window.DCP;
    return {
      textareaLength: ta && ta.value.length,
      textareaHead: ta && ta.value.slice(0, 120),
      cards: cards,
      activePaste: DCP && DCP.modules.demoPasteTxt && DCP.modules.demoPasteTxt._active ? { id: DCP.modules.demoPasteTxt._active.id, cancelled: DCP.modules.demoPasteTxt._active.cancelled } : null,
      bodyTail: document.body.innerText.slice(-1000)
    };
  })()`, returnByValue: true });
  const shot = await c.send('Page.captureScreenshot', { format: 'png' });
  const shotPath = path.join(os.tmpdir(), `dcp-${kind}-probe.png`);
  fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
  c.close();
  chrome.kill('SIGKILL');
  return { kind, action: action.result.value, actionRaw: action.result, state: state.result.value, files: captured.files.slice().map(function (x) { return Object.assign({}, x, { textOccurrences: x.postData ? x.postData.split(LONG_TEXT).length - 1 : 0 }); }), ocr: captured.ocr.slice(), messages: captured.messages.slice(), screenshot: shotPath };
}

const kinds = MODE === 'all' ? ['paste', 'pdf'] : [MODE];
const results = [];
for (const kind of kinds) results.push(await runOne(kind));
console.log(JSON.stringify(results, null, 2));

await new Promise((resolve) => server.close(resolve));
fs.rmSync(tmp, { recursive: true, force: true });
