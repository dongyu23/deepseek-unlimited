'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const bootstrapSource = fs.readFileSync(path.join(ROOT, 'src/bootstrap.js'), 'utf8');

function makeStorage() {
  const values = new Map();
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
    key(index) { return Array.from(values.keys())[index] || null; },
    get length() { return values.size; }
  };
}

function makeDocument(options = {}) {
  const listeners = new Map();
  const document = {
    nodeType: 9,
    readyState: options.readyState || 'complete',
    body: options.body === undefined ? { nodeType: 1 } : options.body,
    documentElement: { nodeType: 1 },
    head: { appendChild() {} },
    defaultView: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      listeners.set(type, (listeners.get(type) || []).filter((item) => item !== fn));
    },
    dispatchEvent(event) {
      for (const fn of (listeners.get(event.type) || []).slice()) fn(event);
      return true;
    },
    createElement(tag) {
      return {
        tagName: tag,
        style: {},
        attributes: {},
        setAttribute(name, value) { this.attributes[name] = String(value); },
        getAttribute(name) { return this.attributes[name] == null ? null : this.attributes[name]; },
        appendChild() {}
      };
    },
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
  return document;
}

function makeContext(options = {}) {
  const localStorage = makeStorage();
  const document = makeDocument(options);
  const window = {
    innerWidth: 1024,
    localStorage,
    addEventListener() {},
    removeEventListener() {}
  };
  document.defaultView = window;
  const context = vm.createContext({
    window,
    document,
    localStorage,
    navigator: { language: 'en-US' },
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    isFinite,
    Promise,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Date,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    TypeError,
    JSON,
    RegExp,
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() {}
      disconnect() {}
    }
  });
  const exposed = bootstrapSource + '\nglobalThis.__DCP = DCP;\n})();';
  vm.runInContext(exposed, context, { filename: 'src/bootstrap.js' });
  const DCP = context.__DCP;
  context.DCP = DCP;
  context.Utils = {
    debounce(fn) {
      let timer = null;
      const wrapped = function () {
        clearTimeout(timer);
        timer = setTimeout(fn, 0);
      };
      wrapped.cancel = function () { clearTimeout(timer); };
      return wrapped;
    }
  };
  return { context, DCP, document, window, localStorage };
}

function load(env, file) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), env.context, { filename: file });
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test('DCP.off removes exact listeners and honours teardown during emit', function () {
  const env = makeContext();
  const calls = [];
  function second() { calls.push('second'); }
  function first() {
    calls.push('first');
    env.DCP.off('demo', second);
  }
  env.DCP.on('demo', first);
  env.DCP.on('demo', second);
  env.DCP.emit('demo');
  assert.deepEqual(calls, ['first']);
  assert.equal(env.DCP.off('demo', first), true);
  env.DCP.emit('demo');
  assert.deepEqual(calls, ['first']);
});

test('main runs initEarly at document-start and defers DOM init until DOMContentLoaded', function () {
  const env = makeContext({ readyState: 'loading' });
  let early = 0;
  let dom = 0;
  let ready = 0;
  env.DCP.modules.demoApi = {
    initEarly() { early += 1; },
    initDOM() { dom += 1; }
  };
  env.DCP.on('dcp:ready', function () { ready += 1; });
  load(env, 'src/main.js');
  assert.equal(early, 1);
  assert.equal(dom, 0);
  assert.equal(ready, 0);

  env.document.dispatchEvent({ type: 'DOMContentLoaded' });
  env.document.dispatchEvent({ type: 'DOMContentLoaded' });
  assert.equal(early, 1);
  assert.equal(dom, 1);
  assert.equal(ready, 1);
  assert.equal(env.DCP.lifecycle.state('demoApi'), 'ready');
});

test('main retries thrown and not-ready init without duplicate successful init', async function () {
  const env = makeContext({ readyState: 'complete' });
  let thrown = 0;
  let notReady = 0;
  let early = 0;
  let earlyDom = 0;
  env.DCP.modules.thinkTimer = {
    init() {
      thrown += 1;
      if (thrown === 1) throw new Error('first fail');
    }
  };
  env.DCP.modules.codeDownload = {
    init() {
      notReady += 1;
      return notReady > 1;
    }
  };
  env.DCP.modules.demoApi = {
    initEarly() {
      early += 1;
      if (early === 1) throw new Error('early fail');
    },
    initDOM() { earlyDom += 1; }
  };
  load(env, 'src/main.js');
  assert.equal(env.DCP.lifecycle.state('thinkTimer'), 'failed');
  assert.equal(env.DCP.lifecycle.state('codeDownload'), 'idle');
  assert.equal(early, 2);
  assert.equal(earlyDom, 0);

  if (env.DCP.lifecycle._retryTimer) clearTimeout(env.DCP.lifecycle._retryTimer);
  env.DCP.lifecycle._retryTimer = null;
  env.DCP.lifecycle.retryPending(false);
  await tick();
  assert.equal(thrown, 2);
  assert.equal(notReady, 2);
  assert.equal(earlyDom, 1);
  assert.equal(env.DCP.lifecycle.state('thinkTimer'), 'ready');
  assert.equal(env.DCP.lifecycle.state('codeDownload'), 'ready');
  assert.equal(env.DCP.lifecycle.state('demoApi'), 'ready');

  env.DCP.lifecycle.boot();
  env.DCP.lifecycle.retryPending(false);
  await tick();
  assert.equal(thrown, 2);
  assert.equal(notReady, 2);
  assert.equal(earlyDom, 1);
  if (env.DCP.lifecycle._retryTimer) clearTimeout(env.DCP.lifecycle._retryTimer);
});

test('UI emits production sessionId payloads while accepting legacy sid input', function () {
  const env = makeContext();
  load(env, 'src/core/utils.js');
  load(env, 'src/core/ui.js');
  const events = [];
  env.DCP.on('ui:session', function (payload) { events.push(payload); });

  env.DCP.emit('session:change', { sessionId: 's2', epoch: 99 });
  assert.equal(env.DCP.ui.currentSid(), 's2');
  assert.deepEqual(plain(events[0]), { sessionId: 's2', epoch: 1 });

  env.DCP.emit('session:change', { sid: 'legacy-s3' });
  assert.equal(env.DCP.ui.currentSid(), 'legacy-s3');
  assert.deepEqual(plain(events[1]), { sessionId: 'legacy-s3', epoch: 2 });

  env.DCP.emit('session:leave', { sessionId: null, epoch: 100 });
  assert.equal(env.DCP.ui.currentSid(), '');
  assert.deepEqual(plain(events[2]), { sessionId: null, epoch: 3 });
});

test('Utils.currentSid never derives demo identity from a main-site URL', function () {
  const env = makeContext();
  env.context.location = { hostname: 'cdn.deepseek.com', pathname: '/a/chat/s/url-must-not-win' };
  load(env, 'src/core/utils.js');
  assert.equal(env.context.Utils.currentSid(), '');
  env.DCP.modules.sessionRuntime = { currentSessionId: function () { return 'official-idb-id'; } };
  assert.equal(env.context.Utils.currentSid(), 'official-idb-id');
});

function makeRuntimeEnv() {
  const env = makeContext();
  const state = {
    active: null,
    title: '',
    users: [],
    messages: [],
    session: null
  };
  const rowA = { name: 'a' };
  const rowB = { name: 'b' };
  const dom = {
    querySelector(selector) {
      if (selector === '.active') return state.active;
      if (selector === '.chat-title') return { textContent: state.title };
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '.user') return state.users;
      if (selector === '.msg') return state.messages;
      return [];
    }
  };
  env.context.document = dom;
  env.DCP.SEL = {
    sidebarItemActive: '.active',
    sidebarItemTitle: '.title',
    chatTitle: '.chat-title',
    userBubble: '.user',
    msg: '.msg'
  };
  env.DCP.qs = function (selector) { return dom.querySelector(selector); };
  env.DCP.qsa = function (selector) { return dom.querySelectorAll(selector); };
  env.DCP.t = function (key) { return key; };
  env.DCP.modules.demoSearch = {
    currentSession: async function () { return state.session; },
    sidebarRowsWithIds: async function () {
      return state.active && state.session ? [{ row: state.active, sid: state.session.id, summary: state.session }] : [];
    },
    invalidateRequests: function () { state.invalidated = (state.invalidated || 0) + 1; }
  };
  load(env, 'src/modules/sessionruntime.js');
  return { env, state, rowA, rowB, runtime: env.DCP.modules.sessionRuntime };
}

test('SessionRuntime switches sessions with identical message counts using official active state', async function () {
  const { env, state, rowA, rowB, runtime } = makeRuntimeEnv();
  const events = [];
  env.DCP.on('session:change', function (payload) { events.push(payload); });
  state.active = rowA;
  state.title = 'same title';
  state.users = [{}];
  state.messages = [{}, {}];
  state.session = { id: 's1', title: 'same title' };
  assert.equal(await runtime.refresh(), true);
  assert.equal(runtime.currentSessionId(), 's1');

  state.active = rowB;
  state.session = { id: 's2', title: 'same title' };
  assert.equal(await runtime.refresh(), true);
  assert.equal(runtime.currentSessionId(), 's2');
  assert.deepEqual(plain(events), [
    { sessionId: 's1', epoch: 1 },
    { sessionId: 's2', epoch: 2 }
  ]);
  assert.equal(state.invalidated, 1);
});

test('SessionRuntime title poll catches same-node SPA text changes', function () {
  const { env, state, runtime } = makeRuntimeEnv();
  let poll = null;
  env.context.setInterval = function (fn) { poll = fn; return 1; };
  env.context.clearInterval = function () {};
  let scheduled = 0;
  runtime.scheduleRefresh = function () { scheduled += 1; };
  state.title = 'before';
  runtime._lastSnapshot = runtime.domSnapshot();
  state.title = 'after';
  runtime.startPolling();
  assert.equal(typeof poll, 'function');
  poll();
  assert.equal(scheduled, 1);
  runtime.destroy();
});

test('SessionRuntime does not teardown on transient null and requires stable official new-chat signals', async function () {
  const { env, state, rowA, runtime } = makeRuntimeEnv();
  const leaves = [];
  env.DCP.on('session:leave', function (payload) { leaves.push(payload); });
  state.active = rowA;
  state.title = 'old title';
  state.users = [{}];
  state.messages = [{}];
  state.session = { id: 's1', title: 'old title' };
  await runtime.refresh();

  state.active = null;
  state.session = null;
  state.title = 'old title';
  await runtime.refresh();
  await runtime.refresh();
  assert.equal(runtime.currentSessionId(), 's1');
  assert.equal(leaves.length, 0);

  state.title = '';
  state.users = [];
  state.messages = [];
  runtime.LEAVE_CONFIRM_MS = 0;
  runtime.NULL_SAMPLE_MIN = 2;
  await runtime.refresh();
  assert.equal(runtime.currentSessionId(), 's1');
  assert.equal(leaves.length, 0);
  await runtime.refresh();
  assert.equal(runtime.currentSessionId(), null);
  assert.deepEqual(plain(leaves), [{ sessionId: null, epoch: 2 }]);
});

test('ctxRing no longer owns session teardown or listens for pointerdown navigation', function () {
  const source = fs.readFileSync(path.join(ROOT, 'src/modules/ctxring.js'), 'utf8');
  assert.doesNotMatch(source, /pointerdown/);
  assert.doesNotMatch(source, /resetForNewChat/);
  assert.doesNotMatch(source, /syncSession/);
  assert.match(source, /DCP\.on\('session:change'/);
  assert.match(source, /DCP\.on\('session:leave'/);
});

test('SessionSync consumes canonical session events, tears down listeners, and has no auto reload/restore path', function () {
  const env = makeContext();
  env.context.Utils.onReady = function () {};
  env.DCP.config = { get: function () { return true; } };
  env.DCP.t = function (key) { return key; };
  load(env, 'src/modules/sessionsync.js');
  const sync = env.DCP.modules.sessionSync;
  assert.equal(typeof sync.openSessionById, 'function');
  assert.equal(typeof sync.restoreOnce, 'undefined');
  assert.equal(typeof sync.scheduleReload, 'undefined');
  assert.equal(typeof sync.tryRestore, 'undefined');

  sync.bindEvents();
  env.DCP.emit('session:change', { sessionId: 'canonical', epoch: 1 });
  assert.equal(sync._activeSid, 'canonical');
  env.DCP.emit('session:change', { sid: 'legacy-should-not-win' });
  assert.equal(sync._activeSid, 'canonical');

  sync.disable();
  env.DCP.emit('session:change', { sessionId: 'detached', epoch: 2 });
  assert.equal(sync._activeSid, 'canonical');
  const source = fs.readFileSync(path.join(ROOT, 'src/modules/sessionsync.js'), 'utf8');
  assert.doesNotMatch(source, /location\.reload\s*\(/);
});

test('bootstrap singleton guard makes duplicate userscript injection idempotent', function () {
  const env = makeContext();
  const first = env.window.DCP || env.DCP;
  // 再注入一次完整 bootstrap + footer；第二个实例必须直接退出
  const secondSource = bootstrapSource + '\nglobalThis.__DCP2 = DCP;\n})();';
  vm.runInContext(secondSource, env.context, { filename: 'src/bootstrap.js#second' });
  assert.equal(env.window.__DCP_SINGLETON__, true);
  assert.equal(env.context.__DCP2, undefined);
  assert.equal(env.DCP, first);
});
