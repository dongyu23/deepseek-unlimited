'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function load(env, file) {
  const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
  vm.runInContext(source, env.context, { filename: file });
}

function makeEnv(configOverrides = {}) {
  const config = Object.assign({
    demoCustom: true,
    demoEndpoint: 'https://third.invalid/v1',
    demoKey: 'third-key',
    demoModel: 'third-model',
    demoBridge: 'off',
    demoMultimodal: true
  }, configOverrides || {});
  const DCP = {
    config: {
      get(key) { return config[key]; },
      set(key, value) { config[key] = value; return { ok: true }; }
    },
    modules: {},
    t(text) { return text; },
    emit() {},
    on() {}
  };
  const Utils = {
    timeoutError(message) { const error = new Error(message); error.name = 'TimeoutError'; return error; },
    withTimeout(promise, ms, message) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Utils.timeoutError(message)), ms);
        Promise.resolve(promise).then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
      });
    },
    toast() {},
    isAbortError(error) { return !!error && error.name === 'AbortError'; }
  };
  const window = { fetch() { return Promise.resolve(new Response('{}')); } };
  const context = vm.createContext({
    DCP,
    Utils,
    window,
    pageWindow() { return window; },
    location: { hostname: 'cdn.deepseek.com' },
    document: {},
    Request,
    Headers,
    URL,
    Response,
    Blob,
    File,
    Uint8Array,
    ArrayBuffer,
    AbortController,
    DOMException,
    Promise,
    setTimeout,
    clearTimeout,
    console,
    isFinite
  });
  const env = { DCP, Utils, config, context, window };
  load(env, 'src/modules/demoapi.js');
  load(env, 'src/modules/demosearch.js');
  load(env, 'src/modules/demobridge.js');
  return env;
}

function imageBody(source) {
  return {
    model: 'deepseek-flash',
    stream: true,
    messages: [{ role: 'user', content: [{ type: 'image', source }] }]
  };
}

function readyRecord(id, dataUrl, name) {
  const rec = {
    id,
    name: name || 'picture.png',
    type: 'image/png',
    mediaType: 'image/png',
    size: 4,
    dataUrl,
    ready: null,
    error: null
  };
  rec.ready = Promise.resolve(rec);
  return rec;
}

test('image source normalization accepts file_id, fileId, blob URLs, and data URLs', () => {
  const env = makeEnv();
  const api = env.DCP.modules.demoApi;
  assert.equal(api.normalizeImageSource({ type: 'file', file_id: 'a' }).file_id, 'a');
  assert.equal(api.normalizeImageSource({ type: 'file', fileId: 'b' }).file_id, 'b');
  assert.equal(api.normalizeImageSource({ type: 'url', url: 'blob:abc' }).type, 'blob');
  const data = api.normalizeImageSource('data:image/png;base64,AAAA');
  assert.equal(data.type, 'base64');
  assert.equal(data.media_type, 'image/png');
  assert.equal(data.data, 'AAAA');
});

test('third-party image conversion resolves the fileId alias and sends base64', async () => {
  const env = makeEnv();
  const api = env.DCP.modules.demoApi;
  api._fileTexts['img-alias'] = readyRecord('img-alias', 'data:image/png;base64,AAAA');
  const result = await api.prepareAttachmentsForTarget(
    imageBody({ type: 'file', fileId: 'img-alias' }),
    'https://third.invalid/v1/messages'
  );
  const source = result.body.messages[0].content[0].source;
  assert.equal(source.type, 'base64');
  assert.equal(source.media_type, 'image/png');
  assert.equal(source.data, 'AAAA');
});

test('same-tab edit/resend reconstructs omitted attachment blocks from official message.files', async () => {
  const env = makeEnv();
  const api = env.DCP.modules.demoApi;
  const search = env.DCP.modules.demoSearch;
  api._fileTexts['img-history'] = readyRecord('img-history', 'data:image/png;base64,BBBB');
  const session = {
    id: 'session-1',
    messages: [{
      id: 'user-1',
      role: 'user',
      content: 'old text',
      files: [{ serverId: 'img-history', name: 'history.png', isImage: true, mimeType: 'image/png' }]
    }]
  };
  search.currentSession = async function () { return session; };
  const body = {
    model: 'deepseek-flash',
    stream: true,
    messages: [{ role: 'user', content: 'edited text' }]
  };
  const prepared = await api._prepareOfficialRequestBody(body, JSON.stringify(body));
  const blocks = prepared.body.messages[0].content;
  assert.equal(blocks[0].type, 'image');
  assert.equal(blocks[0].source.type, 'base64');
  assert.equal(blocks[0].source.data, 'BBBB');
  assert.equal(blocks[1].type, 'text');
  assert.equal(blocks[1].text, 'edited text');
});

test('post-reload fallback matches a session whose request omitted attachment blocks', async () => {
  const env = makeEnv();
  const api = env.DCP.modules.demoApi;
  const search = env.DCP.modules.demoSearch;
  api._fileTexts['img-reload-fallback'] = readyRecord('img-reload-fallback', 'data:image/png;base64,CCCC');
  const session = {
    id: 'session-reload',
    messages: [{
      id: 'user-reload',
      role: 'user',
      content: 'same text',
      files: [{ fileId: 'img-reload-fallback', name: 'reload.png', isImage: true, mimeType: 'image/png' }]
    }]
  };
  search.currentSession = async function () { return null; };
  search.readSessions = async function () { return [session]; };
  const body = {
    model: 'deepseek-flash',
    stream: true,
    messages: [{ role: 'user', content: 'same text' }]
  };
  const prepared = await api._prepareOfficialRequestBody(body, JSON.stringify(body));
  assert.equal(prepared.body.messages[0].content[0].type, 'image');
  assert.equal(prepared.body.messages[0].content[0].source.data, 'CCCC');
});

test('blob URL recovery re-uploads through OfficialUpload and preserves an official file source', async () => {
  const env = makeEnv({ demoEndpoint: '', demoKey: '', demoModel: '' });
  const api = env.DCP.modules.demoApi;
  const blob = new Blob(['png'], { type: 'image/png' });
  let uploaded = null;
  env.DCP.modules.officialUpload = {
    recoverBlob(url) { assert.equal(url, 'blob:recovered'); return Promise.resolve(blob); },
    fileFromBlob(value) { return value; },
    upload(file) {
      uploaded = file;
      return Promise.resolve({
        ok: true,
        fileId: 'file-reuploaded',
        record: { id: 'file-reuploaded', blob, metadata: { filename: 'recovered.png' } }
      });
    }
  };
  const result = await api.prepareAttachmentsForTarget(
    imageBody({ type: 'url', url: 'blob:recovered' }),
    'https://api.deepseek.com/anthropic/v1/messages'
  );
  assert.equal(uploaded, blob);
  assert.equal(result.body.messages[0].content[0].source.type, 'file');
  assert.equal(result.body.messages[0].content[0].source.file_id, 'file-reuploaded');
});

test('missing third-party image bytes fail explicitly with a reattach message', async () => {
  const env = makeEnv();
  const api = env.DCP.modules.demoApi;
  api.FILE_WAIT_TIMEOUT_MS = 10;
  await assert.rejects(
    api.prepareAttachmentsForTarget(
      imageBody({ type: 'file', file_id: 'missing-image' }),
      'https://third.invalid/v1/messages'
    ),
    (error) => error && error.code === 'ATTACHMENT_BYTES_UNAVAILABLE' && /重新添加/.test(error.message)
  );
});

test('bridge outbound conversion rejects missing image bytes instead of sending a text placeholder', () => {
  const env = makeEnv();
  const bridge = env.DCP.modules.demoBridge;
  assert.throws(
    () => bridge.buildOutbound(imageBody({ type: 'file', file_id: 'missing-image' }), {}),
    (error) => error && error.code === 'ATTACHMENT_BYTES_UNAVAILABLE'
  );
});
