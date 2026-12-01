// 无头 Chrome + 原生 CDP：在官方 chat-demo 页面注入油猴脚本，检查占用环 / 速率读数的落位。
// 用法: npm run probe:layout [-- endpoint]
//   或 node tools/headless-probe.mjs deepseek-unlimited.user.js /tmp/shot.png [endpoint]
// 在官方 chat-demo 页面以 document-start 注入脚本（无 GM_* → 脚本退到 localStorage），
// 种好 API key 与 demoCustom/第三方端点配置，输出占用环 / 速率读数 / 发送按钮的落位 JSON 与截图。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [,, userJsPath, shotPath, endpointArg] = process.argv;
const ENDPOINT = endpointArg || 'https://mock.invalid/v1';
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PAGE = 'https://cdn.deepseek.com/chat-demo/';
const userJs = fs.readFileSync(userJsPath, 'utf8').replace('var DCP = {', 'var DCP = window.DCP = {');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dcp-headless-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1400,700',
  '--lang=zh-CN', 'about:blank'
], { stdio: ['ignore', 'ignore', 'pipe'] });
let stderr = '';
chrome.stderr.on('data', (d) => { stderr += d; });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitForPort() {
  const f = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(f)) {
      const [port] = fs.readFileSync(f, 'utf8').split('\n');
      if (port) return Number(port);
    }
    await sleep(100);
  }
  throw new Error('DevTools port not found\n' + stderr);
}

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method) {
      events.push(msg);
    }
  });
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });
  return {
    ready,
    events,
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
  const port = await waitForPort();
  const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const c = cdp(tab.webSocketDebuggerUrl);
  await c.ready;
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 700, deviceScaleFactor: 1, mobile: false });

  // 1. 先到源上种 localStorage：官方 API key + 脚本配置（脚本无 GM_* 时退到 localStorage）
  await c.send('Page.navigate', { url: PAGE });
  await sleep(2500);
  const field = (k) => 'dcp_store_' + encodeURIComponent('dcp_config_v1:field:' + k);
  await c.send('Runtime.evaluate', {
    expression: `(() => {
      localStorage.setItem('chat-demo:api-key', JSON.stringify('sk-headless-test'));
      localStorage.setItem('chat-demo:locale', JSON.stringify('zh-CN'));
      const rec = (v) => JSON.stringify({ value: v, revision: 1, writer: 'seed', updatedAt: Date.now() });
      localStorage.setItem(${JSON.stringify(field('demoCustom'))}, rec(true));
      localStorage.setItem(${JSON.stringify(field('demoEndpoint'))}, rec(${JSON.stringify(ENDPOINT)}));
      localStorage.setItem(${JSON.stringify(field('demoModel'))}, rec('fixture-model'));
      localStorage.setItem(${JSON.stringify(field('demoShowCtxRing'))}, rec(true));
      localStorage.setItem(${JSON.stringify(field('demoShowTps'))}, rec(true));
      return Object.keys(localStorage);
    })()`,
    returnByValue: true
  });

  // 2. document-start 注入脚本（等价油猴 @run-at document-start），再重载
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: userJs });
  await c.send('Page.navigate', { url: PAGE });
  await sleep(4000);

  // 3. 落位体检
  const probe = await c.send('Runtime.evaluate', {
    expression: `(() => {
      const rect = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
      const desc = (el) => el ? { tag: el.tagName, cls: String(el.className || '').slice(0, 50), parent: String(el.parentElement && el.parentElement.className || '').slice(0, 50), rect: rect(el) } : null;
      const DCP = window.DCP;
      const bar = DCP && DCP.modules.toolbar && DCP.modules.toolbar.find();
      const toggles = document.querySelector('[class*="toggles-"]');
      const right = document.querySelector('[class*="right-"]');
      const row = document.querySelector('[class*="functionRow-"]');
      const send = document.querySelector('[class*="sendButton-"]');
      const ring = document.getElementById('dcp-ctx-ring');
      const tps = document.getElementById('dcp-tps-meter');
      const states = DCP && DCP.lifecycle ? Object.fromEntries(DCP.lifecycle.order.map((n) => [n, DCP.lifecycle.state(n)])) : null;
      return {
        version: DCP && DCP.version,
        lifecycle: states,
        cfg: DCP ? { demoCustom: DCP.config.get('demoCustom'), demoEndpoint: DCP.config.get('demoEndpoint'), demoBridge: DCP.config.get('demoBridge'), demoShowCtxRing: DCP.config.get('demoShowCtxRing'), demoShowTps: DCP.config.get('demoShowTps') } : null,
        bridgeActive: !!(DCP && DCP.modules.demoBridge && DCP.modules.demoBridge.active()),
        ringCanShow: !!(DCP && DCP.modules.ctxRing && DCP.modules.ctxRing.canShow()),
        bridgeCaps: DCP && DCP.bridge && DCP.bridge.capabilities,
        toolbarFind: desc(bar),
        row: desc(row), toggles: desc(toggles), right: desc(right), send: desc(send),
        ring: desc(ring), tps: desc(tps),
        ringDisplay: ring && getComputedStyle(ring).display,
        tpsDisplay: tps && getComputedStyle(tps).display,
        tpsText: tps && tps.textContent,
        rightChildren: right ? Array.from(right.children).map((el) => el.id || String(el.className || '').slice(0, 30)) : null,
        rowChildren: row ? Array.from(row.children).map((el) => el.id || String(el.className || '').slice(0, 30)) : null,
        togglesChildren: toggles ? Array.from(toggles.children).map((el) => el.id || String(el.className || '').slice(0, 30)) : null,
        apiDialogOpen: !!document.querySelector('[class*="dialogMain-"]'),
        hasTextarea: !!document.querySelector('textarea'),
        consoleErrors: (window.__dcpErrors || [])
      };
    })()`,
    returnByValue: true
  });
  const shot = await c.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
  console.log(JSON.stringify(probe.result.value, null, 2));
  console.log('screenshot:', shotPath);
  c.close();
}

main().catch((e) => { console.error('FAILED:', e.message); process.exitCode = 1; })
  .finally(() => { chrome.kill('SIGKILL'); fs.rmSync(profile, { recursive: true, force: true }); });
