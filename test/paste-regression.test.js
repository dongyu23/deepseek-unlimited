'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function loadPaste() {
  const DCP = { modules: {}, SEL: { msgEditor: '[aria-label="编辑消息"]' }, t(key) { return key; } };
  const context = vm.createContext({
    DCP,
    UI: { sessionEpoch() { return 1; }, currentSid() { return 's1'; } },
    console,
    Promise,
    Set,
    WeakSet,
    WeakMap,
    Date,
    Math,
    String,
    Number,
    Array,
    Object,
    JSON,
    Error,
    File,
    Blob,
    setTimeout,
    clearTimeout
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/modules/demopastetxt.js'), 'utf8'), context, { filename: 'src/modules/demopastetxt.js' });
  return DCP.modules.demoPasteTxt;
}

test('a paste event already handled by another instance is ignored', function () {
  const paste = loadPaste();
  let touched = false;
  paste.findInput = function () { touched = true; throw new Error('should not run'); };
  const event = {
    defaultPrevented: true,
    clipboardData: { items: [], getData() { return 'x'.repeat(3000); } }
  };
  assert.doesNotThrow(function () { paste.onPaste(event); });
  assert.equal(touched, false);
});

test('long text conversion stops later paste listeners on the same element', function () {
  const paste = loadPaste();
  const ta = {
    tagName: 'TEXTAREA',
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    matches() { return false; },
    focus() {},
    setSelectionRange() {},
    dispatchEvent() {},
    isConnected: true
  };
  const composer = { contains(node) { return node === ta; }, isConnected: true };
  const input = { previousElementSibling: null, isConnected: true };
  const button = { tagName: 'BUTTON', disabled: false };
  input.previousElementSibling = button;
  paste.findInput = function () { return input; };
  paste.findComposer = function () { return composer; };
  paste.findUploadBtn = function () { return button; };
  paste.deleteSelection = function () { return false; };
  paste.feed = function () { return Promise.resolve({ ok: true, card: {} }); };
  let prevented = false;
  let stopped = false;
  const event = {
    defaultPrevented: false,
    clipboardData: { items: [], getData() { return 'x'.repeat(3000); } },
    currentTarget: ta,
    preventDefault() { prevented = true; this.defaultPrevented = true; },
    stopImmediatePropagation() { stopped = true; }
  };
  paste.onPaste(event);
  assert.equal(prevented, true);
  assert.equal(stopped, true);
});

test('bootstrap has a page-level singleton guard against duplicate injection', function () {
  const source = fs.readFileSync(path.join(ROOT, 'src/bootstrap.js'), 'utf8');
  assert.match(source, /window\.__DCP_SINGLETON__/);
  assert.match(source, /window\.__DCP_SINGLETON__ = true/);
});
