'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function loadPaste() {
  const DCP = { modules: {}, t(key) { return key; } };
  const context = vm.createContext({ DCP, console, Promise, Set, WeakSet, WeakMap, Date, Math, String, Number, Array, Object, JSON, Error });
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

test('bootstrap has a page-level singleton guard against duplicate injection', function () {
  const source = fs.readFileSync(path.join(ROOT, 'src/bootstrap.js'), 'utf8');
  assert.match(source, /window\.__DCP_SINGLETON__/);
  assert.match(source, /window\.__DCP_SINGLETON__ = true/);
});
