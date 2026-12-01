/* ============================================================
 * modules/sessionruntime：官方 demo 会话身份的薄适配层
 *
 * 不猜 URL、不看 pointerdown、不按消息数判断切换。身份只来自官方
 * DemoSearch.currentSession()/sidebarRowsWithIds()、官方 active 侧栏行/标题，
 * 以及它们读取的 chat-demo IndexedDB。瞬时 DOM 缺失不会提交离开；新对话
 * 需要官方信号连续稳定后才发 session:leave。
 * ============================================================ */
var SessionRuntime = {
  TITLE_POLL_MS: 1500,
  REFRESH_DEBOUNCE_MS: 60,
  LEAVE_CONFIRM_MS: 1200,
  NULL_SAMPLE_MIN: 2,

  _sessionId: null,
  _session: null,
  _epoch: 0,
  _inited: false,
  _observer: null,
  _pollTimer: null,
  _refreshTimer: null,
  _refreshToken: 0,
  _lastSnapshot: null,
  _nullSince: 0,
  _nullSamples: 0,

  currentSessionId: function () {
    return this._sessionId || null;
  },

  currentSession: function () {
    return this._session;
  },

  epoch: function () {
    return this._epoch;
  },

  normalize: function (value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  },

  activeRow: function () {
    var SEL = DCP.SEL || {};
    var row = null;
    if (SEL.sidebarItemActive) {
      row = DCP.qs ? DCP.qs(SEL.sidebarItemActive) : document.querySelector(SEL.sidebarItemActive);
    }
    if (row) return row;
    var items = SEL.sidebarItem ? (DCP.qsa ? DCP.qsa(SEL.sidebarItem) : document.querySelectorAll(SEL.sidebarItem)) : [];
    for (var i = 0; i < items.length; i++) {
      if (/(^|\s)active-/.test(items[i].className || '')) return items[i];
    }
    return null;
  },

  titleText: function (row) {
    var SEL = DCP.SEL || {};
    var title = SEL.chatTitle ? document.querySelector(SEL.chatTitle) : null;
    var text = this.normalize(title && title.textContent);
    if (text || !row) return text;
    var activeTitle = SEL.sidebarItemTitle ? row.querySelector(SEL.sidebarItemTitle) : null;
    return this.normalize((activeTitle || row).textContent);
  },

  domSnapshot: function () {
    var SEL = DCP.SEL || {};
    var row = this.activeRow();
    var users = SEL.userBubble ? document.querySelectorAll(SEL.userBubble).length : 0;
    var messages = SEL.msg ? document.querySelectorAll(SEL.msg).length : 0;
    return {
      row: row,
      title: this.titleText(row),
      users: users,
      messages: messages
    };
  },

  sameSnapshot: function (a, b) {
    return !!(a && b && a.row === b.row && a.title === b.title && a.users === b.users && a.messages === b.messages);
  },

  isConfirmedNewChatDom: function (snapshot) {
    if (!snapshot || snapshot.row || snapshot.users || snapshot.messages) return false;
    var title = this.normalize(snapshot.title).toLowerCase();
    if (!title) return true;
    return title === this.normalize(DCP.t('新对话')).toLowerCase() || title === 'new chat' || title === 'new conversation';
  },

  resetNullConfirmation: function () {
    this._nullSince = 0;
    this._nullSamples = 0;
  },

  commitSession: function (sid, session) {
    sid = sid ? String(sid) : null;
    if (!sid || sid === this._sessionId) {
      if (sid) this._session = session || this._session;
      this.resetNullConfirmation();
      return false;
    }
    var previous = this._sessionId;
    var search = DCP.modules && DCP.modules.demoSearch;
    this._sessionId = sid;
    this._session = session || null;
    this._epoch += 1;
    this.resetNullConfirmation();
    // 首个身份补全不能打断刚刚发起的请求；只在已确认的会话之间切换时
    // 推进 DemoSearch 的请求纪元。
    if (previous && search && typeof search.invalidateRequests === 'function') search.invalidateRequests();
    DCP.emit('session:change', { sessionId: sid, epoch: this._epoch });
    return true;
  },

  commitLeave: function () {
    if (!this._sessionId) {
      this.resetNullConfirmation();
      return false;
    }
    var search = DCP.modules && DCP.modules.demoSearch;
    this._sessionId = null;
    this._session = null;
    this._epoch += 1;
    this.resetNullConfirmation();
    if (search && typeof search.invalidateRequests === 'function') search.invalidateRequests();
    DCP.emit('session:leave', { sessionId: null, epoch: this._epoch });
    return true;
  },

  refresh: async function () {
    var search = DCP.modules && DCP.modules.demoSearch;
    if (!search || typeof search.currentSession !== 'function') return false;
    var token = ++this._refreshToken;
    var before = this.domSnapshot();
    var sessionPromise = Promise.resolve().then(function () { return search.currentSession(); });
    var rowsPromise = typeof search.sidebarRowsWithIds === 'function'
      ? Promise.resolve().then(function () { return search.sidebarRowsWithIds(); })
      : Promise.resolve([]);
    var result = await Promise.all([
      sessionPromise.catch(function () { return null; }),
      rowsPromise.catch(function () { return []; })
    ]);
    if (token !== this._refreshToken) return false;
    var after = this.domSnapshot();
    // 异步 IDB 读取期间官方已经切页：丢弃这次快照，马上按新 DOM 再解析。
    if (!this.sameSnapshot(before, after)) {
      this.scheduleRefresh(0);
      return false;
    }
    this._lastSnapshot = after;
    var session = result[0] || null;
    var entries = result[1] || [];
    var activeEntry = null;
    for (var i = 0; i < entries.length; i++) {
      if (entries[i] && entries[i].row === after.row) { activeEntry = entries[i]; break; }
    }
    var sid = session && session.id || activeEntry && activeEntry.sid || null;
    if (sid) return this.commitSession(sid, session || (activeEntry && activeEntry.summary) || null);

    // currentSession() 的 null 可能只是 SPA 切换中的瞬时状态。只有官方
    // active 行/标题/消息区连续呈现欢迎页，才确认已经离开旧会话。
    if (!this.isConfirmedNewChatDom(after)) {
      this.resetNullConfirmation();
      return false;
    }
    var now = Date.now();
    if (!this._nullSince) this._nullSince = now;
    this._nullSamples += 1;
    if (this._sessionId && this._nullSamples >= this.NULL_SAMPLE_MIN &&
        now - this._nullSince >= this.LEAVE_CONFIRM_MS) {
      return this.commitLeave();
    }
    return false;
  },

  scheduleRefresh: function (delay) {
    if (this._refreshTimer) clearTimeout(this._refreshTimer);
    var self = this;
    this._refreshTimer = setTimeout(function () {
      self._refreshTimer = null;
      self.refresh().catch(function () {});
    }, delay == null ? this.REFRESH_DEBOUNCE_MS : Math.max(0, Number(delay) || 0));
  },

  startPolling: function () {
    if (this._pollTimer) return;
    var self = this;
    this._pollTimer = setInterval(function () {
      var snapshot = self.domSnapshot();
      // SPA 可能原地改 title 文本而不产生 childList；低频官方标题轮询兜底。
      if (!self.sameSnapshot(snapshot, self._lastSnapshot)) self.scheduleRefresh(0);
    }, this.TITLE_POLL_MS);
  },

  bindDom: function () {
    if (this._observer || !document.body || typeof MutationObserver === 'undefined') return;
    var self = this;
    var options = {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'aria-current']
    };
    if (DCP.ui && typeof DCP.ui.observeRelevant === 'function') {
      this._observer = DCP.ui.observeRelevant(document.body, function () { self.scheduleRefresh(); }, options);
    } else {
      this._observer = new MutationObserver(function () { self.scheduleRefresh(); });
      this._observer.observe(document.body, options);
    }
  },

  init: function () {
    if (this._inited) return true;
    if (!document.body) return false;
    this._inited = true;
    this.bindDom();
    this.startPolling();
    this.scheduleRefresh(0);
    return true;
  },

  destroy: function () {
    this._refreshToken += 1;
    if (this._observer) { try { this._observer.disconnect(); } catch (e) {} }
    if (this._pollTimer) clearInterval(this._pollTimer);
    if (this._refreshTimer) clearTimeout(this._refreshTimer);
    this._observer = null;
    this._pollTimer = null;
    this._refreshTimer = null;
    this._inited = false;
  }
};
DCP.modules.sessionRuntime = SessionRuntime;
