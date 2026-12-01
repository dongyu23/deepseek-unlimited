/* ============================================================
 * OfficialUpload：把本地 File/Blob 交回官网隐藏 input 的上传管线
 *
 * 不手搓 multipart、不伪造上传接口、不注入自定义上传 UI。这里只负责：
 *   1. 按 accept（image/* 或 .txt）选官方隐藏 input；
 *   2. DataTransfer + change 触发官网 itself 的上传；
 *   3. 等官方附件卡 / Files API 返回的 file_id；
 *   4. 从官方卡片或 blob:/data: URL 恢复正文，供编辑重发使用。
 * ============================================================ */
var OfficialUpload = {
  POLL_MS: 50,
  TIMEOUT_MS: 8000,

  qsa: function (selector, root) {
    root = root || document;
    if (DCP.qsa) return DCP.qsa(selector, root);
    return root.querySelectorAll ? Array.prototype.slice.call(root.querySelectorAll(selector)) : [];
  },
  acceptMatches: function (actual, wanted) {
    var tokens = String(actual || '').toLowerCase().split(',').map(function (v) { return v.trim(); }).filter(Boolean);
    wanted = String(wanted || '').toLowerCase();
    if (wanted === 'image/*') {
      return tokens.some(function (token) {
        return token === 'image/*' || /^image\//.test(token) ||
          /^\.(?:png|jpe?g|gif|webp|bmp|avif|svg|svgz|ico|tiff?|apng|jfif)$/.test(token);
      });
    }
    if (wanted === '.txt') return tokens.indexOf('.txt') !== -1 || tokens.indexOf('text/plain') !== -1;
    return tokens.indexOf(wanted) !== -1;
  },
  findInput: function (accept) {
    var inputs = this.qsa('input[type="file"]');
    for (var i = 0; i < inputs.length; i++) {
      var input = inputs[i];
      if (input.disabled) continue;
      if (this.acceptMatches(input.accept, accept)) return input;
    }
    return null;
  },
  findComposer: function (input) {
    var node = input;
    while (node && node !== document.body) {
      if (node.querySelector && node.querySelector('textarea')) return node;
      node = node.parentElement;
    }
    return null;
  },
  cardList: function (composer) {
    if (!composer) return [];
    var cards = [];
    if (DCP.qsa) cards = this.qsa('fileCard', composer);
    if (!cards.length && composer.querySelectorAll) {
      cards = Array.prototype.slice.call(composer.querySelectorAll('[class*="card-"][title], [data-file-card]'));
    }
    return cards.filter(function (card) {
      return !!(card.querySelector && (card.querySelector('button') || card.querySelector('a[download]') || card.querySelector('img')));
    });
  },
  cardName: function (card) {
    if (!card) return '';
    var link = card.querySelector ? card.querySelector('a[download]') : null;
    return String(card.getAttribute('title') || card.getAttribute('data-file-name') ||
      (link && link.getAttribute('download')) || card.getAttribute('aria-label') || '').trim();
  },
  cardFileId: function (card) {
    if (!card) return '';
    var attrs = ['data-file-id', 'data-fileId', 'data-server-id', 'data-id'];
    for (var i = 0; i < attrs.length; i++) {
      var value = card.getAttribute && card.getAttribute(attrs[i]);
      if (value) return String(value);
    }
    var link = card.querySelector ? card.querySelector('a[href]') : null;
    var href = link && (link.getAttribute('href') || link.href) || '';
    var match = /\/files\/([^/?#]+)/.exec(href) || /[?&](?:file_id|fileId)=([^&#]+)/.exec(href);
    return match ? decodeURIComponent(match[1]) : '';
  },
  cardBlobUrl: function (card) {
    if (!card) return '';
    var nodes = [];
    if (card.querySelectorAll) nodes = Array.prototype.slice.call(card.querySelectorAll('img[src], a[href], source[src]'));
    for (var i = 0; i < nodes.length; i++) {
      var url = nodes[i].getAttribute('src') || nodes[i].getAttribute('href') || nodes[i].src || nodes[i].href || '';
      if (/^blob:/i.test(url)) return url;
    }
    var attr = card.getAttribute && (card.getAttribute('data-blob-url') || card.getAttribute('data-file-url'));
    return attr && /^blob:/i.test(attr) ? attr : '';
  },
  cardMatchesFile: function (card, file) {
    if (!card || !file) return false;
    var name = this.cardName(card);
    return !!name && name === String(file.name || '');
  },
  findCardForOperation: function (op) {
    var cards = this.cardList(op.composer);
    var matches = [];
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      if (op.beforeCards && op.beforeCards.has(card)) continue;
      if (this.cardMatchesFile(card, op.file)) matches.push(card);
    }
    return matches.length ? matches[matches.length - 1] : null;
  },
  dispatchFile: function (input, file) {
    try {
      var dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      var event = null;
      if (input.ownerDocument && input.ownerDocument.defaultView && input.ownerDocument.defaultView.Event) {
        event = new input.ownerDocument.defaultView.Event('change', { bubbles: true });
      } else event = new Event('change', { bubbles: true });
      input.dispatchEvent(event);
      return true;
    } catch (e) { return false; }
  },
  operationCurrent: function (op) {
    if (!op || op.cancelled) return false;
    if (typeof op.isCurrent === 'function') return op.isCurrent();
    if (op.composer && op.composer.isConnected === false) return false;
    if (op.input && op.input.isConnected === false) return false;
    if (op.ta && op.ta.isConnected === false) return false;
    return true;
  },
  feed: function (input, file, composer, op) {
    op = op || {};
    op.beforeCards = new Set(this.cardList(composer));
    op.startedAt = op.startedAt || Date.now();
    if (!this.dispatchFile(input, file)) return Promise.resolve({ ok: false, card: null, cancelled: false, error: 'feed_failed' });
    var self = this;
    return new Promise(function (resolve) {
      var settled = false;
      function finish(result) {
        if (settled) return;
        settled = true;
        if (op.pollTimer) clearTimeout(op.pollTimer);
        op.pollTimer = null;
        op.resolveFeed = null;
        resolve(result);
      }
      op.resolveFeed = finish;
      (function poll() {
        if (settled) return;
        if (!self.operationCurrent(op)) return finish({ ok: false, card: null, cancelled: true });
        var card = self.findCardForOperation(op);
        if (card) return finish({ ok: true, card: card });
        if (Date.now() - op.startedAt > (op.timeoutMs || self.TIMEOUT_MS)) return finish({ ok: false, card: null, cancelled: false, error: 'timeout' });
        op.pollTimer = setTimeout(poll, op.pollMs || self.POLL_MS);
      })();
    });
  },
  findCardForSource: function (source, options) {
    options = options || {};
    if (typeof source === 'string') source = { url: source };
    source = source || {};
    var composer = options.composer || null;
    if (!composer) {
      var input = this.findInput(source.file_id ? 'image/*' : '.txt');
      composer = input ? this.findComposer(input) : document;
    }
    var cards = this.cardList(composer);
    var id = source.file_id || source.fileId || '';
    var name = source.name || source.filename || '';
    var url = source.url || source.src || source.href || '';
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      if (id && this.cardFileId(card) === String(id)) return card;
      if (url && this.cardBlobUrl(card) === url) return card;
      if (name && this.cardName(card) === String(name)) return card;
    }
    return !id && !name && !url && cards.length === 1 ? cards[0] : null;
  },
  recoverBlobFromCard: function (card) {
    var url = this.cardBlobUrl(card);
    return url ? this.recoverBlob(url) : Promise.resolve(null);
  },
  recoverBlob: function (source, options) {
    options = options || {};
    if (!source) return Promise.resolve(null);
    if (typeof source !== 'string' && typeof source.size === 'number' && typeof source.arrayBuffer === 'function') {
      return Promise.resolve(source);
    }
    if (typeof source === 'object') {
      if (source.blob || source.file) return Promise.resolve(source.blob || source.file);
      source = source.url || source.src || source.href || source.dataUrl || source.blobUrl || '';
    }
    source = String(source || '');
    if (!source) return Promise.resolve(null);
    if (/^data:/i.test(source)) return Promise.resolve(this.dataUrlToBlob(source));
    var api = DCP.modules && DCP.modules.demoApi;
    var fetchImpl = options.fetchImpl || (api && api._origFetch) || window.fetch;
    if (typeof fetchImpl !== 'function') return Promise.reject(new Error('fetch unavailable'));
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = setTimeout(function () { if (controller) controller.abort(); }, options.timeoutMs || this.TIMEOUT_MS);
    var init = controller ? { signal: controller.signal } : {};
    return Promise.resolve().then(function () { return fetchImpl(source, init); }).then(function (resp) {
      if (!resp || !resp.ok) throw new Error('blob fetch failed');
      return resp.blob();
    }).finally(function () { clearTimeout(timer); });
  },
  dataUrlToBlob: function (dataUrl) {
    var api = DCP.modules && DCP.modules.demoApi;
    if (api && typeof api._dataUrlToBlob === 'function') return api._dataUrlToBlob(dataUrl);
    var match = /^data:([^,]*?),(.*)$/is.exec(String(dataUrl || ''));
    if (!match || typeof Blob === 'undefined') return null;
    var mime = String(match[1].split(';')[0] || 'application/octet-stream');
    var bytes;
    if (/;base64$/i.test(match[1])) {
      var clean = match[2].replace(/\s+/g, '').replace(/=+$/, '');
      bytes = [];
      var acc = 0, bits = 0;
      for (var i = 0; i < clean.length; i++) {
        var value = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(clean[i]);
        if (value < 0) continue;
        acc = (acc << 6) | value; bits += 6;
        if (bits >= 8) { bits -= 8; bytes.push((acc >> bits) & 255); }
      }
    } else {
      var decoded = '';
      try { decoded = typeof decodeURIComponent === 'function' ? decodeURIComponent(match[2]) : match[2]; } catch (e) { decoded = match[2]; }
      bytes = [];
      for (var j = 0; j < decoded.length; j++) bytes.push(decoded.charCodeAt(j) & 255);
    }
    var array = typeof Uint8Array !== 'undefined' ? new Uint8Array(bytes) : bytes;
    return new Blob([array], { type: mime });
  },
  blobToDataUrl: function (blob) {
    var api = DCP.modules && DCP.modules.demoApi;
    if (api && typeof api._blobToDataUrl === 'function') return api._blobToDataUrl(blob);
    return new Promise(function (resolve, reject) {
      if (typeof FileReader === 'undefined') { reject(new Error('FileReader unavailable')); return; }
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(reader.error || new Error('blob read failed')); };
      reader.readAsDataURL(blob);
    });
  },
  fileFromBlob: function (blob, filename, type) {
    filename = String(filename || 'image.png');
    type = String(type || blob.type || 'application/octet-stream');
    if (typeof File !== 'undefined') {
      try { return new File([blob], filename, { type: type }); } catch (e) {}
    }
    var file = new Blob([blob], { type: type });
    try { file.name = filename; } catch (e) {}
    return file;
  },
  upload: function (file, options) {
    options = options || {};
    var self = this;
    var accept = options.accept || (/^image\//i.test(file.type || '') ? 'image/*' : '.txt');
    var input = options.input || this.findInput(accept);
    if (!input) return Promise.resolve({ ok: false, card: null, fileId: null, error: 'input_unavailable' });
    var composer = options.composer || this.findComposer(input);
    if (!composer) return Promise.resolve({ ok: false, card: null, fileId: null, error: 'composer_unavailable' });
    var startedAt = Date.now();
    var op = {
      input: input, file: file, composer: composer, startedAt: startedAt,
      cancelled: false, pollTimer: null,
      beforeCards: new Set(this.cardList(composer))
    };
    if (options.signal && options.signal.aborted) return Promise.resolve({ ok: false, card: null, fileId: null, cancelled: true });
    var promise = null, cancelFn = null;
    var onAbort = function () { if (cancelFn) cancelFn(); };
    if (options.signal) {
      try { options.signal.addEventListener('abort', onAbort, { once: true }); } catch (e) {}
    }
    promise = new Promise(function (resolve) {
      var settled = false;
      function finish(result) {
        if (settled) return;
        settled = true;
        if (op.pollTimer) clearTimeout(op.pollTimer);
        op.pollTimer = null;
        if (options.signal) { try { options.signal.removeEventListener('abort', onAbort); } catch (e) {} }
        resolve(result);
      }
      cancelFn = function () {
        op.cancelled = true;
        if (op.pollTimer) clearTimeout(op.pollTimer);
        finish({ ok: false, card: null, fileId: null, cancelled: true });
      };
      if (!self.dispatchFile(input, file)) {
        finish({ ok: false, card: null, fileId: null, error: 'feed_failed' });
        return;
      }
      (function poll() {
        if (settled) return;
        if (op.cancelled) { finish({ ok: false, card: null, fileId: null, cancelled: true }); return; }
        var card = self.findCardForOperation(op);
        var api = DCP.modules && DCP.modules.demoApi;
        var rec = api && typeof api.findFileRecordForUpload === 'function' ? api.findFileRecordForUpload(file, startedAt) : null;
        var fileId = self.cardFileId(card) || (rec && rec.id) || '';
        if (fileId) {
          if (!rec && api && typeof api.rememberFile === 'function') {
            rec = api.rememberFile(fileId, file, { filename: file.name, mime_type: file.type, size_bytes: file.size });
          }
          finish({
            ok: true, card: card, fileId: String(fileId), record: rec || null,
            metadata: (rec && rec.metadata) || { filename: file.name, mime_type: file.type, size_bytes: file.size }
          });
          return;
        }
        if (Date.now() - startedAt > (options.timeoutMs || self.TIMEOUT_MS)) {
          finish({ ok: false, card: card, fileId: null, error: 'timeout' });
          return;
        }
        op.pollTimer = setTimeout(poll, self.POLL_MS);
      })();
    });
    promise.cancel = function () { if (cancelFn) cancelFn(); };
    return promise;
  },
  uploadBlob: function (blob, filename, options) {
    var file = this.fileFromBlob(blob, filename, blob && blob.type);
    return this.upload(file, options);
  },
  resolveAndUpload: function (source, options) {
    options = options || {};
    var self = this;
    return this.recoverBlob(source, options).then(function (blob) {
      if (!blob) throw new Error('attachment bytes unavailable');
      return self.uploadBlob(blob, options.filename || 'image.png', options);
    });
  }
};
DCP.modules.officialUpload = OfficialUpload;

/* ============================================================
 * modules/demoPasteTxt：复刻官方「粘贴大段文本自动转成 txt 附件」
 *
 * 每次转换都是一个 operation/session/input-version 事务。只有仍处于同一
 * 会话、同一输入框且输入版本未变化时才恢复文本或记录撤销；轮询可取消，
 * 附件卡按文件名精确关联，避免把并发上传的其它卡片当成本次结果。
 * ============================================================ */
var DemoPasteTxt = {
  LIMIT: 2000,
  POLL_MS: 100,
  POLL_TIMEOUT: 4000,

  _bound: new WeakSet(),
  _versions: new WeakMap(),
  _active: null,
  _rec: null,
  _internalInput: null,
  _observer: null,
  _operationSequence: 0,

  /* ---------- 定位 ---------- */
  findInput: function () {
    return OfficialUpload.findInput('.txt');
  },

  findUploadBtn: function (input) {
    var node = input ? input.previousElementSibling : null;
    while (node) {
      if (node.tagName === 'BUTTON') return node;
      var button = node.querySelector ? node.querySelector('button') : null;
      if (button) return button;
      node = node.previousElementSibling;
    }
    return null;
  },

  findComposer: function (input) {
    return OfficialUpload.findComposer(input);
  },

  cardList: function (composer) {
    return OfficialUpload.cardList(composer);
  },

  countCards: function (composer) {
    return this.cardList(composer).length;
  },

  /* ---------- 版本与事务 ---------- */
  getVersion: function (ta) {
    if (!ta) return 0;
    return this._versions.get(ta) || 0;
  },

  bumpVersion: function (ta) {
    if (!ta) return 0;
    var next = this.getVersion(ta) + 1;
    this._versions.set(ta, next);
    return next;
  },

  invalidateUndo: function (ta) {
    if (this._rec && (!ta || this._rec.ta === ta)) this._rec = null;
  },

  isOperationCurrent: function (op) {
    return !!(op && !op.cancelled && op.epoch === UI.sessionEpoch() && op.sid === UI.currentSid() &&
      op.composer && op.composer.isConnected && op.ta && op.ta.isConnected);
  },

  isRecordCurrent: function (rec) {
    return !!(rec && this.isOperationCurrent(rec) && rec.card && rec.card.isConnected &&
      this.getVersion(rec.ta) === rec.inputVersion);
  },

  cancelOperation: function (op) {
    if (!op) return;
    op.cancelled = true;
    if (op.pollTimer) clearTimeout(op.pollTimer);
    op.pollTimer = null;
    if (typeof op.resolveFeed === 'function') {
      var resolve = op.resolveFeed;
      op.resolveFeed = null;
      resolve({ ok: false, card: null, cancelled: true });
    }
    if (this._active === op) this._active = null;
  },

  cancelActive: function () {
    if (this._active) this.cancelOperation(this._active);
  },

  resetSession: function () {
    this.cancelActive();
    this._rec = null;
    this._internalInput = null;
  },

  /* ---------- 粘贴判定 ---------- */
  onPaste: function (e) {
    // 同一粘贴事件若已被另一个转换实例处理，不再生成第二份 .txt 附件
    if (e.defaultPrevented) return;
    var cd = e.clipboardData;
    if (!cd) return;
    var items = cd.items;
    if (items) {
      for (var i = 0; i < items.length; i++) {
        if (items[i] && items[i].kind === 'file') return;
      }
    }
    var text = cd.getData('text/plain');
    if (!text) return;
    var ta = e.currentTarget;
    if (!ta || ta.tagName !== 'TEXTAREA') return;
    if (ta.matches && ta.matches(DCP.SEL.msgEditor)) return;
    var input = this.findInput();
    if (!input) return;
    var composer = this.findComposer(input);
    if (!composer || !composer.contains(ta)) return;
    var btn = this.findUploadBtn(input);
    if (!btn || btn.disabled) return;
    if (text.length <= this.LIMIT) return;

    e.preventDefault();
    // 同元素上可能还有旧版/另一份脚本的 paste 监听器。只 preventDefault
    // 仍会让旧监听器继续执行并再生成一份 .txt；这里同时截断后续监听。
    e.stopImmediatePropagation();
    this.cancelActive();
    this._rec = null;
    var s0 = ta.selectionStart;
    var s1 = ta.selectionEnd;
    var op = {
      id: ++this._operationSequence,
      epoch: UI.sessionEpoch(),
      sid: UI.currentSid(),
      composer: composer,
      input: input,
      ta: ta,
      text: text,
      at: s0,
      cancelled: false,
      pollTimer: null,
      resolveFeed: null,
      startedAt: Date.now()
    };
    this._active = op;
    var delInUndo = false;
    this._internalInput = ta;
    try {
      delInUndo = this.deleteSelection(ta, s0, s1);
    } finally {
      this._internalInput = null;
    }
    op.delInUndo = delInUndo;
    this.bumpVersion(ta);
    op.inputVersion = this.getVersion(ta);

    var file;
    try {
      file = new File([text], this.txtName(text), { type: 'text/plain;charset=utf-8' });
    } catch (err) {
      if (this.isOperationCurrent(op) && this.getVersion(ta) === op.inputVersion) {
        this.insertText(ta, text, s0, false);
      }
      this.cancelOperation(op);
      return;
    }
    op.file = file;
    var self = this;
    this.feed(input, file, composer, op).then(function (result) {
      if (self._active === op) self._active = null;
      if (!result || !result.ok || result.cancelled) {
        if (!result || result.cancelled || !self.isOperationCurrent(op)) return;
        if (self.getVersion(ta) !== op.inputVersion) return;
        self.insertText(ta, text, s0, false);
        Utils.toast(DCP.t('内容已恢复到输入框'));
        return;
      }
      if (!self.isOperationCurrent(op) || self.getVersion(ta) !== op.inputVersion) return;
      self._rec = {
        kind: 'converted',
        text: text,
        at: s0,
        card: result.card,
        delInUndo: delInUndo,
        composer: composer,
        input: input,
        ta: ta,
        epoch: op.epoch,
        sid: op.sid,
        inputVersion: op.inputVersion,
        cancelled: false
      };
    });
  },

  /* ---------- 选区删除 ---------- */
  setNativeValue: function (ta, value) {
    var setter = null;
    try {
      setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    } catch (e) {}
    if (setter) setter.call(ta, value);
    else ta.value = value;
  },

  deleteSelection: function (ta, s0, s1) {
    if (s0 === s1) return false;
    ta.focus();
    if (document.activeElement === ta && document.execCommand && document.execCommand('delete', false)) return true;
    this.setNativeValue(ta, ta.value.slice(0, s0) + ta.value.slice(s1));
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.setSelectionRange(s0, s0);
    return false;
  },

  /* ---------- 把 File 交给页面上传管线 ---------- */
  cardName: function (card) {
    return OfficialUpload.cardName(card);
  },

  cardMatchesFile: function (card, file) {
    return OfficialUpload.cardMatchesFile(card, file);
  },

  findCardForOperation: function (op) {
    return OfficialUpload.findCardForOperation(op);
  },

  feed: function (input, file, composer, op) {
    if (op) {
      if (op.timeoutMs == null) op.timeoutMs = this.POLL_TIMEOUT;
      if (op.pollMs == null) op.pollMs = this.POLL_MS;
    }
    return OfficialUpload.feed(input, file, composer, op);
  },

  /* ---------- 文本写回输入框 ---------- */
  insertText: function (ta, text, pos, focus) {
    if (!ta || !ta.isConnected) return false;
    if (focus) ta.focus();
    var at = pos == null ? ta.value.length : Math.max(0, Math.min(pos, ta.value.length));
    if (focus && document.activeElement === ta && document.execCommand && document.execCommand('insertText', false, text)) {
      this.bumpVersion(ta);
      return true;
    }
    this._internalInput = ta;
    this.setNativeValue(ta, ta.value.slice(0, at) + text + ta.value.slice(at));
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    this._internalInput = null;
    try { ta.setSelectionRange(at + text.length, at + text.length); } catch (e) {}
    this.bumpVersion(ta);
    return true;
  },

  /* ---------- Ctrl/Cmd+Z 撤销这次转换 ---------- */
  isUndoEvent: function (e) {
    if (String(e.key || '').toLowerCase() !== 'z' || e.altKey || e.shiftKey) return false;
    var platform = '';
    try { platform = navigator.platform || navigator.userAgent || ''; } catch (err) {}
    var mac = /mac|iphone|ipad|ipod/i.test(platform);
    if (mac) return !!(e.metaKey && !e.ctrlKey);
    if (platform) return !!(e.ctrlKey && !e.metaKey);
    return e.ctrlKey !== e.metaKey;
  },

  deleteButton: function (card) {
    if (!card) return null;
    return UI.findByLabels(card, ['删除', '移除', 'Remove', 'Delete'], 'button', true) ||
      (card.querySelector ? card.querySelector('button') : null);
  },

  onKey: function (e) {
    var rec = this._rec;
    if (!rec) return;
    if (e.currentTarget !== rec.ta && e.target !== rec.ta) return;
    if (!this.isRecordCurrent(rec)) {
      this._rec = null;
      return;
    }
    if (!this.isUndoEvent(e)) {
      this._rec = null;
      return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    this._rec = null;
    var remove = this.deleteButton(rec.card);
    if (remove) Utils.realClick(remove);
    if (rec.delInUndo && document.execCommand) {
      this._internalInput = rec.ta;
      try { document.execCommand('undo', false); } catch (err) {}
      this._internalInput = null;
    }
    if (this.isOperationCurrent(rec) && this.getVersion(rec.ta) === rec.inputVersion) {
      this.insertText(rec.ta, rec.text, rec.at, false);
    }
  },

  /* ---------- 绑定 ---------- */
  bind: function () {
    var input = this.findInput();
    if (!input) return;
    var composer = this.findComposer(input);
    if (!composer) return;
    var self = this;
    DCP.qsa('textarea', composer).forEach(function (ta) {
      if (ta.matches && ta.matches(DCP.SEL.msgEditor)) return;
      if (self._bound.has(ta)) return;
      self._bound.add(ta);
      ta.addEventListener('paste', function (e) { self.onPaste(e); }, true);
      ta.addEventListener('keydown', function (e) { self.onKey(e); }, true);
      ta.addEventListener('input', function () {
        if (self._internalInput === ta) return;
        self.bumpVersion(ta);
        self.invalidateUndo(ta);
      });
    });
  },

  /* ---------- 文件名（官方算法） ---------- */
  txtName: function (text) {
    var RE_WORD = /[\p{L}\p{N}]/u;
    var RE_NON_LATIN = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;
    var isWord = function (ch) { return !!ch && RE_WORD.test(ch) && !RE_NON_LATIN.test(ch); };
    var RE_BAD = /[\\/:*?"<>|\x00-\x1f]/g;
    var newline = text.search(/\r|\n/);
    var first = newline === -1 ? text : text.slice(0, newline);
    if (first.length > 50) {
      var cut = 50;
      if (isWord(first[49]) && isWord(first[50])) {
        var at = 50;
        while (at > 0 && isWord(first[at - 1])) at -= 1;
        if (at > 0) cut = at;
      }
      first = first.slice(0, cut);
    }
    var name = first.replace(RE_BAD, '').replace(/\s+/g, ' ').trim();
    return (name || this.fallbackName()) + '.txt';
  },

  fallbackName: function () {
    var lang = '';
    try { lang = localStorage.getItem('latestReminderLanguage') || navigator.language || ''; } catch (e) {}
    return /^zh/i.test(lang) ? '粘贴的文本' : 'Pasted text';
  },

  init: function () {
    if (location.hostname !== 'cdn.deepseek.com') return;
    if (this._inited) return;
    this._inited = true;
    var self = this;
    Utils.onReady(function () {
      self.bind();
      self._observer = UI.observeRelevant(document.body, function () { self.bind(); }, {
        childList: true,
        subtree: true
      });
    });
    DCP.on('session:change', function () { self.resetSession(); });
    DCP.on('session:leave', function () { self.resetSession(); });
  },

  destroy: function () {
    if (this._observer) this._observer.disconnect();
    this._observer = null;
    this.resetSession();
  }
};
DCP.modules.demoPasteTxt = DemoPasteTxt;
