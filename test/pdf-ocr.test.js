'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src/modules/officialdocument.js'), 'utf8');

function makeEnv(fetchImpl) {
  const persisted = [];
  const DCP = {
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
    AbortController,
    Response,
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
    Error
  });
  vm.runInContext(source, context, { filename: 'src/modules/officialdocument.js' });
  return { doc: DCP.modules.officialDocument, DCP, persisted };
}

function pdfFile() {
  return new File(['%PDF-1.4\n%%EOF'], 'probe.pdf', { type: 'application/pdf' });
}

test('parsePdf sends rich_layout_recognition before file and formats page text', async function () {
  let captured = null;
  const env = makeEnv(async function (url, init) {
    captured = { url, init };
    return new Response(JSON.stringify({
      id: 'ocr-1',
      object: 'ocr.result',
      purpose: 'rich_layout_recognition',
      page_count: 2,
      pages: [
        { index: 0, text: '第一页 马特乌斯', finish_reason: 'stop' },
        { index: 1, text: '第二页 莫塔', finish_reason: 'length' }
      ],
      usage: { input_tokens: 10, output_tokens: 5 }
    }), { status: 200 });
  });
  const parsed = await env.doc.parsePdf(pdfFile(), 'sk-official');
  assert.equal(captured.url, 'https://api.deepseek.com/v1/tools/ocr');
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.headers.Authorization, 'Bearer sk-official');
  const entries = Array.from(captured.init.body.entries());
  assert.deepEqual(entries.map(function (entry) { return entry[0]; }), ['purpose', 'file']);
  assert.equal(entries[0][1], 'rich_layout_recognition');
  assert.equal(entries[1][1].name, 'probe.pdf');
  assert.equal(parsed.pageCount, 2);
  assert.match(parsed.text, /第 1 页/);
  assert.match(parsed.text, /第一页 马特乌斯/);
  assert.match(parsed.text, /第二页 莫塔/);
  assert.match(parsed.text, /文本可能不完整/);
  assert.equal(parsed.truncated, true);
});

test('parsePdf surfaces HTTP and OCR body errors', async function () {
  const httpEnv = makeEnv(async function () {
    return new Response(JSON.stringify({ error: { message: 'context_length_exceeded' } }), { status: 400 });
  });
  await assert.rejects(httpEnv.doc.parsePdf(pdfFile(), 'sk-official'), /PDF 解析失败：context_length_exceeded/);

  const bodyEnv = makeEnv(async function () {
    return new Response(JSON.stringify({ error: { message: 'OCR did not finish in time' } }), { status: 200 });
  });
  await assert.rejects(bodyEnv.doc.parsePdf(pdfFile(), 'sk-official'), /OCR did not finish in time/);
});

test('ensureText caches OCR text on the file record and persists it once', async function () {
  let calls = 0;
  const env = makeEnv(async function () {
    calls++;
    return new Response(JSON.stringify({
      id: 'ocr-2',
      purpose: 'rich_layout_recognition',
      page_count: 1,
      pages: [{ index: 0, text: 'PDF_OCR_TEXT', finish_reason: 'stop' }]
    }), { status: 200 });
  });
  const rec = { id: 'file-1', name: 'probe.pdf', type: 'application/pdf', file: pdfFile(), blob: pdfFile() };
  const first = await env.doc.ensureText(rec, 'sk-official');
  const second = await env.doc.ensureText(rec, 'sk-official');
  assert.equal(first, rec);
  assert.equal(second, rec);
  assert.equal(calls, 1);
  assert.match(rec.text, /PDF_OCR_TEXT/);
  assert.equal(rec.parsedBy, 'deepseek-ocr');
  assert.equal(rec.ocrPageCount, 1);
  assert.equal(env.persisted.length, 1);
});

test('ensureText requires the official key and original bytes', async function () {
  const env = makeEnv(async function () { throw new Error('should not fetch'); });
  await assert.rejects(env.doc.ensureText({ name: 'probe.pdf', file: pdfFile() }, ''), /PDF 解析需要官方 DeepSeek API Key/);
  await assert.rejects(env.doc.ensureText({ name: 'probe.pdf' }, 'sk-official'), /PDF 原始文件不可用/);
});

test('empty OCR pages keep a placeholder so page count matches the body', async function () {
  const env = makeEnv(async function () {
    return new Response(JSON.stringify({
      id: 'ocr-empty',
      purpose: 'rich_layout_recognition',
      page_count: 2,
      pages: [
        { index: 0, text: '', finish_reason: 'stop' },
        { index: 1, text: '第二页有文字', finish_reason: 'stop' }
      ]
    }), { status: 200 });
  });
  const parsed = await env.doc.parsePdf(pdfFile(), 'sk-official');
  assert.match(parsed.text, /共 2 页/);
  assert.match(parsed.text, /第 1 页/);
  assert.match(parsed.text, /本页未识别到文字/);
  assert.match(parsed.text, /第 2 页/);
});

test('a failed OCR is cached on the record so resending does not repeatedly bill', async function () {
  let calls = 0;
  const env = makeEnv(async function () {
    calls++;
    return new Response(JSON.stringify({ error: { message: 'temporary failure' } }), { status: 503 });
  });
  const rec = { id: 'file-fail', name: 'probe.pdf', type: 'application/pdf', file: pdfFile(), blob: pdfFile() };
  await assert.rejects(env.doc.ensureText(rec, 'sk-official'), /temporary failure/);
  await assert.rejects(env.doc.ensureText(rec, 'sk-official'), /temporary failure/);
  assert.equal(calls, 1);
  assert.equal(rec.ocrError, 'PDF 解析失败：temporary failure');
  assert.equal(env.persisted.length, 1);
  assert.equal(env.persisted[0].ocrError, 'PDF 解析失败：temporary failure');
});
