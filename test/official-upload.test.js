'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src/modules/demopastetxt.js'), 'utf8');

function makeCard(name, fileId, blobUrl) {
  const button = {};
  const link = {
    getAttribute(key) {
      if (key === 'download') return name;
      if (key === 'href') return blobUrl || '';
      return null;
    },
    href: blobUrl || ''
  };
  const image = { getAttribute(key) { return key === 'src' ? blobUrl || '' : null; }, src: blobUrl || '' };
  return {
    isConnected: true,
    getAttribute(key) {
      if (key === 'title' || key === 'data-file-name') return name;
      if (key === 'data-file-id' || key === 'data-fileId') return fileId || null;
      if (key === 'data-blob-url') return blobUrl || null;
      return null;
    },
    querySelector(selector) {
      if (selector === 'button') return button;
      if (selector === 'a[download]' || selector === 'a[href]') return link;
      return null;
    },
    querySelectorAll(selector) {
      if (selector.indexOf('img') === 0) return blobUrl ? [image] : [];
      if (selector.indexOf('a') === 0) return blobUrl ? [link] : [];
      return [];
    }
  };
}

function makeInput(accept, onChange) {
  return {
    accept,
    disabled: false,
    isConnected: true,
    files: [],
    ownerDocument: { defaultView: { Event } },
    dispatchEvent(event) {
      if (event.type === 'change' && onChange) onChange(this);
    }
  };
}

function makeEnv(options = {}) {
  const cards = (options.cards || []).slice();
  const imageInput = makeInput('image/*', options.onImageChange);
  const textInput = makeInput('.txt', options.onTextChange);
  const composer = {
    isConnected: true,
    parentElement: null,
    querySelector(selector) { return selector === 'textarea' ? {} : null; }
  };
  imageInput.parentElement = composer;
  textInput.parentElement = composer;
  const document = { body: {} };
  composer.parentElement = document.body;
  const DCP = {
    modules: {},
    qsa(selector, root) {
      if (selector === 'input[type="file"]') return [imageInput, textInput];
      if (selector === 'fileCard') return cards;
      return [];
    },
    t(text) { return text; }
  };
  class DataTransfer {
    constructor() {
      this.files = [];
      this.items = { add: (file) => { this.files.push(file); } };
    }
  }
  const context = vm.createContext({
    DCP,
    document,
    window: { fetch: options.fetch },
    DataTransfer,
    Event,
    Blob,
    File,
    Promise,
    setTimeout,
    clearTimeout,
    console
  });
  vm.runInContext(source, context, { filename: 'src/modules/demopastetxt.js' });
  return {
    DCP,
    context,
    cards,
    imageInput,
    textInput,
    composer,
    upload: DCP.modules.officialUpload,
    paste: DCP.modules.demoPasteTxt
  };
}

test('OfficialUpload selects the official hidden input by accept', () => {
  const env = makeEnv();
  assert.equal(env.upload.findInput('image/*'), env.imageInput);
  assert.equal(env.upload.findInput('.txt'), env.textInput);
  assert.equal(env.upload.findInput('application/pdf'), null);
});

test('OfficialUpload recognizes extension-only image accept lists used by the demo', () => {
  const env = makeEnv();
  assert.equal(env.upload.acceptMatches('.png,.jpg,.jpeg,.webp,.txt', 'image/*'), true);
  assert.equal(env.upload.acceptMatches('.txt,.md', 'image/*'), false);
});

test('OfficialUpload feeds a File through DataTransfer + change and waits for official file_id', async () => {
  let dispatchedFile = null;
  const env = makeEnv({
    onImageChange(input) {
      dispatchedFile = input.files[0];
      env.cards.push(makeCard('picture.png', 'file-image-1'));
    }
  });
  const record = { id: 'file-image-1', name: 'picture.png', metadata: { filename: 'picture.png' } };
  env.DCP.modules.demoApi = {
    findFileRecordForUpload(file) { return file === dispatchedFile ? record : null; },
    rememberFile() { return record; }
  };
  const file = new File(['png'], 'picture.png', { type: 'image/png' });
  const result = await env.upload.upload(file, { timeoutMs: 200 });
  assert.equal(dispatchedFile, file);
  assert.equal(result.ok, true);
  assert.equal(result.fileId, 'file-image-1');
  assert.equal(result.card, env.cards[0]);
});

test('OfficialUpload recovers blob URLs and data URLs without custom upload requests', async () => {
  const blob = new Blob(['blob-bytes'], { type: 'image/png' });
  let fetched = '';
  const env = makeEnv({
    fetch(url) {
      fetched = url;
      return Promise.resolve({ ok: true, blob() { return Promise.resolve(blob); } });
    }
  });
  const recovered = await env.upload.recoverBlob('blob:https://example.invalid/abc');
  assert.equal(fetched, 'blob:https://example.invalid/abc');
  assert.equal(await recovered.text(), 'blob-bytes');
  const fromData = env.upload.dataUrlToBlob('data:text/plain;base64,aGVsbG8=');
  assert.equal(await fromData.text(), 'hello');
});

test('OfficialUpload correlates cards by file id, name, or blob URL', () => {
  const card = makeCard('matched.png', 'file-9', 'blob:matched');
  const env = makeEnv({ cards: [card] });
  assert.equal(env.upload.findCardForSource({ file_id: 'file-9' }), card);
  assert.equal(env.upload.findCardForSource({ name: 'matched.png' }), card);
  assert.equal(env.upload.findCardForSource({ url: 'blob:matched' }), card);
});
