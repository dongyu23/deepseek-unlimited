'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function makeEnv(fetchImpl) {
  const persisted = [];
  const DCP = {
    config: { get(key) { return key === 'demoMultimodal' ? true : undefined; } },
    modules: {
      demoApi: {
        _origFetch: fetchImpl,
        _persistFileRecord(rec) { persisted.push(rec); return Promise.resolve(true); }
      }
    },
    t(key, vars) {
      return String(key).replace(/\{(\w+)\}/g, function (_, name) {
        return vars && vars[name] != null ? String(vars[name]) : '{' + name + '}';
      });
    }
  };
  const context = vm.createContext({
    DCP,
    window: { fetch: fetchImpl },
    FormData,
    File,
    Blob,
    Headers,
    Request,
    URL,
    Response,
    AbortController,
    setTimeout,
    clearTimeout,
    Promise,
    Math,
    Date,
    String,
    Number,
    Array,
    Object,
    JSON,
    Error,
    isFinite
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/modules/demoapi.js'), 'utf8'), context, { filename: 'src/modules/demoapi.js' });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/modules/officialdocument.js'), 'utf8'), context, { filename: 'src/modules/officialdocument.js' });
  const api = DCP.modules.demoApi;
  api._origFetch = fetchImpl;
  api._persistFileRecord = function (rec) { persisted.push(rec); return Promise.resolve(true); };
  api.waitForFiles = async function () {};
  return { api, doc: DCP.modules.officialDocument, DCP, persisted };
}

function requestBody() {
  return {
    model: 'deepseek-flash',
    stream: true,
    messages: [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'file', file_id: 'file-pdf-1' } },
        { type: 'text', text: '总结这份 PDF' }
      ]
    }]
  };
}

function pdfRecord() {
  const file = new File(['%PDF-1.4\n%%EOF'], 'probe.pdf', { type: 'application/pdf' });
  return { id: 'file-pdf-1', name: 'probe.pdf', type: 'application/pdf', file, blob: file, text: undefined };
}

test('official target keeps the PDF document file_id and does not call OCR', async function () {
  let fetchCalls = 0;
  const env = makeEnv(async function () { fetchCalls++; throw new Error('should not fetch'); });
  env.api.loadFileRecord = async function () { return pdfRecord(); };
  const result = await env.api.prepareAttachmentsForTarget(
    requestBody(),
    'https://api.deepseek.com/anthropic/v1/messages',
    {},
    'sk-official'
  );
  const block = result.body.messages[0].content[0];
  assert.equal(block.type, 'document');
  assert.deepEqual(JSON.parse(JSON.stringify(block.source)), { type: 'file', file_id: 'file-pdf-1' });
  assert.equal(fetchCalls, 0);
});

test('third-party target calls DeepSeek OCR and inlines the recognized PDF text', async function () {
  let fetchCalls = 0;
  const env = makeEnv(async function () {
    fetchCalls++;
    return new Response(JSON.stringify({
      id: 'ocr-1',
      purpose: 'rich_layout_recognition',
      page_count: 1,
      pages: [{ index: 0, text: 'PDF_OCR_INLINE_TEXT', finish_reason: 'stop' }]
    }), { status: 200 });
  });
  env.api.loadFileRecord = async function () { return pdfRecord(); };
  const result = await env.api.prepareAttachmentsForTarget(
    requestBody(),
    'https://mock.invalid/v1/messages',
    {},
    'sk-official'
  );
  const blocks = result.body.messages[0].content;
  assert.equal(blocks[0].type, 'text');
  assert.match(blocks[0].text, /PDF_OCR_INLINE_TEXT/);
  assert.equal(blocks[1].text, '总结这份 PDF');
  assert.equal(fetchCalls, 1);
  assert.equal(env.persisted.length, 1);
});

test('third-party PDF without the official key fails clearly instead of silently dropping the document', async function () {
  const env = makeEnv(async function () { throw new Error('should not fetch'); });
  env.api.loadFileRecord = async function () { return pdfRecord(); };
  await assert.rejects(
    env.api.prepareAttachmentsForTarget(requestBody(), 'https://mock.invalid/v1/messages', {}, ''),
    /PDF 解析需要官方 DeepSeek API Key/
  );
});
