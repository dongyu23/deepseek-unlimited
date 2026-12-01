// 无头 Chrome 复现桥接中断：官方 chat-demo + 本地 HTTPS 模拟 Anthropic 端点。
// 用法:
//   node tools/headless-repro.mjs [mode] [message]
// mode: normal | null-stop | finish-reason | idle-timeout | early-eof | context-400
// 默认消息就是用户提供的那条足球转会费核实请求。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const USER_JS = path.join(ROOT, 'deepseek-unlimited.user.js');
const MODE = process.argv[2] || 'normal';
const MESSAGE = process.argv[3] || '马特乌斯的买断费用约为35亿韩元，至于莫塔，同样有合同在身的他，也需要乙方支付一笔不菲的转会费。根据韩国方面的估测，这两人的转会费总额约在50亿至60亿韩元区间(375万美金至450万美金)，这个数字之于安养FC，堪称一笔巨款，几乎是:一线队球员一个赛季的工资总额。；；鉴别真假仔细调研两人真实的转会费与现有工资，仔细查韩国的一手信息';
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PAGE = 'https://cdn.deepseek.com/chat-demo/';
const IDLE_MS = Number(process.env.REPRO_IDLE_MS || 46000);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcp-repro-'));
const keyFile = path.join(tmp, 'key.pem');
const certFile = path.join(tmp, 'cert.pem');
const certGen = spawnSync('openssl', [
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', keyFile, '-out', certFile, '-days', '1',
  '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'
], { stdio: 'ignore' });
if (certGen.status !== 0) throw new Error('openssl cert generation failed');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sse = (obj) => 'data: ' + JSON.stringify(obj) + '\n\n';
const captured = { requests: [], responses: [], serverErrors: [], network: [] };

function writeCommon(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Private-Network': 'true'
  });
}

async function streamNormal(res, { intermediateNull = false, finishReason = false, idleMs = 0 } = {}) {
  writeCommon(res);
  const send = async (obj, delay = 40) => { if (delay) await sleep(delay); if (!res.destroyed) res.write(sse(obj)); };
  await send({ type: 'message_start', message: { id: 'msg_mock', type: 'message', role: 'assistant', model: 'fixture-model', content: [], stop_reason: null, usage: { input_tokens: 321, output_tokens: 0 } } });
  if (idleMs) await sleep(idleMs);
  await send({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
  await send({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先核对两人合同与韩国一手报道。' } });
  await send({ type: 'content_block_stop', index: 0 });
  await send({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
  await send({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '这是一条无头模拟回答，用于观察桥接是否会把正常流误判为中断。' } });
  await send({ type: 'content_block_stop', index: 1 });
  if (intermediateNull) {
    // 一些兼容层会在最终 delta 前先发一条 stop_reason:null 的 usage 更新
    await send({ type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 5 } });
  }
  const delta = finishReason ? { finish_reason: 'stop' } : { stop_reason: 'end_turn' };
  await send({ type: 'message_delta', delta, usage: { output_tokens: 42 } });
  await send({ type: 'message_stop' });
  if (!res.destroyed) res.end();
}

const server = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
    return;
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body = null;
  try { body = JSON.parse(raw); } catch {}
  captured.requests.push({ url: req.url, bytes: Buffer.byteLength(raw), body });
  try {
    if (MODE === 'context-400') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'context_length_exceeded: prompt is too long' } }));
      return;
    }
    if (MODE === 'early-eof') {
      writeCommon(res);
      res.write(sse({ type: 'message_start', message: { id: 'msg_mock', type: 'message', role: 'assistant', model: 'fixture-model', content: [], stop_reason: null, usage: { input_tokens: 321, output_tokens: 0 } } }));
      res.write(sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
      res.write(sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '只输出半句就断流。' } }));
      res.write(sse({ type: 'content_block_stop', index: 0 }));
      res.end();
      return;
    }
    await streamNormal(res, {
      intermediateNull: MODE === 'null-stop',
      finishReason: MODE === 'finish-reason',
      idleMs: MODE === 'idle-timeout' ? IDLE_MS : 0
    });
  } catch (e) {
    captured.serverErrors.push(String(e && e.message || e));
    if (!res.destroyed) res.end();
  }
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const endpoint = `https://127.0.0.1:${port}/v1`;

const profile = path.join(tmp, 'profile');
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--ignore-certificate-errors', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--window-size=1400,700', '--lang=zh-CN', 'about:blank'
], { stdio: ['ignore', 'ignore', 'pipe'] });
let chromeStderr = '';
chrome.stderr.on('data', (d) => { chromeStderr += d; });

async function waitForPort() {
  const f = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(f)) {
      const [p] = fs.readFileSync(f, 'utf8').split('\n');
      if (p) return Number(p);
    }
    await sleep(100);
  }
  throw new Error('DevTools port not found\n' + chromeStderr);
}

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
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });
  return {
    ready,
    on(method, fn) { if (!listeners.has(method)) listeners.set(method, []); listeners.get(method).push(fn); },
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const mid = ++id;
        pending.set(mid, { resolve, reject });
        ws.send(JSON.stringify({ id: mid, method, params }));
      });
    },
    close() { ws.close(); }
  };
}

async function main() {
  const debugPort = await waitForPort();
  const tab = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json();
  const c = cdp(tab.webSocketDebuggerUrl);
  await c.ready;
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Network.enable');
  c.on('Network.requestWillBeSent', (p) => {
    if (p.request && !/\.(js|css|png|svg|woff2?|ico)(\?|$)/.test(p.request.url)) captured.network.push({ event: 'request', url: p.request.url, method: p.request.method, type: p.type });
  });
  c.on('Network.loadingFailed', (p) => {
    if (/127\.0\.0\.1|mock\.invalid|api\.deepseek\.com/.test(p.errorText || '') || true) captured.network.push({ event: 'failed', errorText: p.errorText, canceled: p.canceled, type: p.type });
  });
  c.on('Network.responseReceived', (p) => {
    if (p.response && !/\.(js|css|png|svg|woff2?|ico)(\?|$)/.test(p.response.url)) captured.network.push({ event: 'response', url: p.response.url, status: p.response.status, type: p.type });
  });
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 700, deviceScaleFactor: 1, mobile: false });

  // 先打开源，种 localStorage（脚本无 GM_* 时退到页面存储）
  await c.send('Page.navigate', { url: PAGE });
  await sleep(2500);
  const field = (k) => 'dcp_store_' + encodeURIComponent('dcp_config_v1:field:' + k);
  await c.send('Runtime.evaluate', {
    expression: `(() => {
      localStorage.setItem('chat-demo:api-key', JSON.stringify('sk-headless-test'));
      localStorage.setItem('chat-demo:locale', JSON.stringify('zh-CN'));
      const rec = (v) => JSON.stringify({ value: v, revision: 1, writer: 'seed', updatedAt: Date.now() });
      localStorage.setItem(${JSON.stringify(field('demoCustom'))}, rec(true));
      localStorage.setItem(${JSON.stringify(field('demoEndpoint'))}, rec(${JSON.stringify(endpoint)}));
      localStorage.setItem(${JSON.stringify(field('demoModel'))}, rec('fixture-model'));
      localStorage.setItem(${JSON.stringify(field('demoShowCtxRing'))}, rec(true));
      localStorage.setItem(${JSON.stringify(field('demoShowTps'))}, rec(true));
      localStorage.setItem(${JSON.stringify(field('demoTitleSource'))}, rec('off'));
      localStorage.setItem(${JSON.stringify(field('demoToolMode'))}, rec('searchapi'));
      return true;
    })()`,
    returnByValue: true
  });

  // 捕获控制台与 DCP 事件；暴露 DCP 供探针读取
  const capture = `(() => {
    window.__repro = { events: [], logs: [] };
    const oldError = console.error, oldWarn = console.warn, oldLog = console.log;
    console.error = function(...a) { window.__repro.logs.push({ level: 'error', text: a.map(String).join(' ') }); return oldError.apply(console, a); };
    console.warn = function(...a) { window.__repro.logs.push({ level: 'warn', text: a.map(String).join(' ') }); return oldWarn.apply(console, a); };
    console.log = function(...a) { window.__repro.logs.push({ level: 'log', text: a.map(String).join(' ') }); return oldLog.apply(console, a); };
  })();`;
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: capture });
  const userJs = fs.readFileSync(USER_JS, 'utf8').replace('var DCP = {', 'var DCP = window.DCP = {');
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: userJs });
  await c.send('Page.navigate', { url: PAGE });
  await sleep(4000);

  await c.send('Runtime.evaluate', {
    expression: `(() => {
      const DCP = window.DCP;
      if (!DCP) return { ok: false, reason: 'DCP missing' };
      ['ctx:api','tps:start','tps:update','tps:idle','session:activity','bridge:error'].forEach(function (name) {
        DCP.on(name, function (payload) { window.__repro.events.push({ name: name, payload: payload }); });
      });
      const api = DCP.modules.demoApi;
      ['_isOfficialRequest','_isOfficialMessageBody','_prepareOfficialRequestBody','_rewriteAndFetch','patchFetch'].forEach(function (name) {
        if (!api || typeof api[name] !== 'function') return;
        const orig = api[name];
        api[name] = function () {
          const args = Array.prototype.slice.call(arguments);
          window.__repro.logs.push({ level: 'trace', text: name + ' enter ' + args.map(function (a) { try { return typeof a === 'string' ? a.slice(0, 120) : JSON.stringify(a).slice(0, 120); } catch (e) { return String(a); } }).join(' | ') });
          let result;
          try { result = orig.apply(this, args); }
          catch (e) { window.__repro.logs.push({ level: 'trace', text: name + ' throw ' + e }); throw e; }
          if (result && typeof result.then === 'function') {
            return result.then(function (v) { window.__repro.logs.push({ level: 'trace', text: name + ' resolve' }); return v; }, function (e) { window.__repro.logs.push({ level: 'trace', text: name + ' reject ' + e }); throw e; });
          }
          window.__repro.logs.push({ level: 'trace', text: name + ' return' });
          return result;
        };
      });
      DCP.config.set('demoKey', 'test-key');
      return { ok: true, version: DCP.version, keySet: !!DCP.config.get('demoKey') };
    })()`,
    returnByValue: true
  });

  // 通过原生 setter + input 事件填入 React 受控 textarea，再点发送
  const focusResult = await c.send('Runtime.evaluate', {
    expression: `(() => {
      const ta = document.querySelector('textarea:not([aria-label="编辑消息"]):not([aria-label="Edit message"])');
      if (!ta) return { ok: false, reason: 'textarea missing' };
      ta.focus();
      return { ok: true, valueLength: ta.value.length };
    })()`,
    returnByValue: true
  });
  await c.send('Input.insertText', { text: MESSAGE });
  await sleep(300);
  const sendResult = await c.send('Runtime.evaluate', {
    expression: `(() => {
      const ta = document.querySelector('textarea:not([aria-label="编辑消息"]):not([aria-label="Edit message"])');
      const btn = document.querySelector('[class*="sendButton-"]');
      return { ok: !!ta, valueLength: ta && ta.value.length, value: ta && ta.value, hasSend: !!btn, disabled: btn && btn.classList.contains('disabled-ed6f47') };
    })()`,
    returnByValue: true
  });
  const clickResult = await c.send('Runtime.evaluate', {
    expression: `(() => {
      const btn = document.querySelector('[class*="sendButton-"]');
      if (!btn) return { ok: false, reason: 'send button missing' };
      btn.click();
      return { ok: true, disabled: btn.classList.contains('disabled-ed6f47') };
    })()`,
    returnByValue: true
  });

  // 等桥接终止事件（done/stopped/error）；长静默复现可用 REPRO_WAIT_MS 延长
  const started = Date.now();
  const waitMs = Math.max(75000, Number(process.env.REPRO_WAIT_MS || 0) || 0);
  let terminal = null;
  while (Date.now() - started < waitMs) {
    const r = await c.send('Runtime.evaluate', {
      expression: `(() => {
        const DCP = window.DCP, R = window.__repro;
        const activities = (R.events || []).filter(function (e) { return e.name === 'session:activity'; });
        const last = activities[activities.length - 1];
        const toasts = Array.from(document.querySelectorAll('[class*="toast-"]')).map(function (el) { return el.textContent; });
        return { last: last || null, toasts: toasts, bodyText: document.body.innerText.slice(-1200) };
      })()`,
      returnByValue: true
    });
    const v = r.result.value;
    if (v.last && ['done', 'stopped', 'error'].includes(v.last.payload.state)) { terminal = v; break; }
    await sleep(250);
  }

  const final = await c.send('Runtime.evaluate', {
    expression: `(() => {
      const R = window.__repro || { events: [], logs: [] };
      const DCP = window.DCP;
      const ring = document.getElementById('dcp-ctx-ring');
      const tps = document.getElementById('dcp-tps-meter');
      return {
        version: DCP && DCP.version,
        config: DCP && { demoCustom: DCP.config.get('demoCustom'), demoEndpoint: DCP.config.get('demoEndpoint'), demoBridge: DCP.config.get('demoBridge'), demoTitleSource: DCP.config.get('demoTitleSource') },
        bridgeActive: !!(DCP && DCP.modules.demoBridge && DCP.modules.demoBridge.active()),
        fetchInfo: { wrapped: window.__dcpFetchWrapper === window.fetch, hasWrapper: !!window.__dcpFetchWrapper, fetchHead: String(window.fetch).slice(0, 160), origHead: DCP && DCP.modules.demoApi && String(DCP.modules.demoApi._origFetch).slice(0, 160) },
        events: R.events,
        logs: R.logs,
        toasts: Array.from(document.querySelectorAll('[class*="toast-"]')).map(function (el) { return el.textContent; }),
        bodyTail: document.body.innerText.slice(-1600),
        ring: ring && { parent: String(ring.parentElement && ring.parentElement.className || ''), display: getComputedStyle(ring).display },
        tps: tps && { parent: String(tps.parentElement && tps.parentElement.className || ''), display: getComputedStyle(tps).display, text: tps.textContent },
        textareaValueAfter: (document.querySelector('textarea:not([aria-label="编辑消息"]):not([aria-label="Edit message"])') || {}).value,
        messageNodes: document.querySelectorAll('[class*="message-"]').length,
        userBubbles: document.querySelectorAll('[class*="bubble-"]').length
      };
    })()`,
    returnByValue: true
  });
  const shot = await c.send('Page.captureScreenshot', { format: 'png' });
  const shotPath = path.join(tmp, `repro-${MODE}.png`);
  fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));

  const request = captured.requests.find(function (r) { return r.body && Array.isArray(r.body.messages) && r.body.messages.some(function (m) { return m.role === 'user' && JSON.stringify(m.content).includes('马特乌斯'); }); }) || captured.requests[captured.requests.length - 1];
  const userMessages = request && request.body && Array.isArray(request.body.messages)
    ? request.body.messages.filter(function (m) { return m.role === 'user'; }) : [];
  const summary = {
    mode: MODE,
    messageChars: MESSAGE.length,
    endpoint: endpoint,
    send: sendResult.result.value,
    focus: focusResult.result.value,
    click: clickResult.result.value,
    request: request && {
      bytes: request.bytes,
      model: request.body && request.body.model,
      messages: request.body && request.body.messages && request.body.messages.length,
      userMessages: userMessages.length,
      lastUserChars: userMessages.length ? JSON.stringify(userMessages[userMessages.length - 1].content).length : 0,
      hasAttachments: !!(request.body && JSON.stringify(request.body).includes('"type":"file"'))
    },
    elapsedMs: Date.now() - started,
    terminal: terminal && terminal.last,
    final: final.result.value,
    serverErrors: captured.serverErrors,
    network: captured.network,
    screenshot: shotPath
  };
  console.log(JSON.stringify(summary, null, 2));
  c.close();
}

main().catch((e) => { console.error('FAILED:', e.stack || e.message); process.exitCode = 1; })
  .finally(async () => {
    chrome.kill('SIGKILL');
    await new Promise((resolve) => server.close(resolve));
    // 保留截图，清掉 profile/证书
    const shots = fs.readdirSync(tmp).filter((f) => f.endsWith('.png'));
    for (const f of shots) {
      const dest = path.join(os.tmpdir(), `dcp-repro-${MODE}-${f}`);
      fs.copyFileSync(path.join(tmp, f), dest);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
