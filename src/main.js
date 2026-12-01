/* ============================================================
 * main：初始化（chat-demo 第三方模型适配）
 *
 * 顺序：sessionRuntime（官方会话身份）→ toolbar（工具条定位，ctxRing/tpsMeter 要用）
 *       → demoApi（early fetch 补丁 + DOM 设置面板）→ ctxRing（占用环）
 *       → tpsMeter（实时速率）→ demoSearch / sessionSync / thinkTimer /
 *       codedownload / sessionPin / continueGen / editCaret / officialAnimations /
 *       preview / demoPasteTxt / tabTitle
 * ============================================================ */
(function () {
  var order = [
    'sessionRuntime',
    'toolbar',
    'demoApi',
    'ctxRing',
    'tpsMeter',
    'demoSearch',
    'sessionSync',
    'thinkTimer',
    'codeDownload',
    'sessionPin',
    'continueGen',
    'editCaret',
    'officialAnimations',
    'preview',
    'demoPasteTxt',
    'tabTitle'
  ];

  var lifecycle = {
    RETRY_BASE_MS: 100,
    RETRY_MAX_MS: 5000,
    order: order,
    booted: false,
    readyEmitted: false,
    _retryTimer: null,
    _retryDelay: 100,
    _observer: null,
    _domSchedule: null
  };

  function moduleState(m) {
    if (!m) return 'missing';
    if (m._initState) return m._initState;
    return m._inited ? 'ready' : 'idle';
  }

  function setModuleState(m, state) {
    if (!m) return;
    m._initState = state;
    m._inited = state === 'ready';
  }

  function hasInitWork(m, early) {
    if (!m) return false;
    if (early) return typeof m.initEarly === 'function' && m._earlyState !== 'ready';
    if (typeof m.initDOM === 'function' || typeof m.init === 'function') return true;
    return typeof m.initEarly === 'function' && m._earlyState !== 'ready';
  }

  function invoke(m, fn) {
    var result = fn.call(m);
    if (result && typeof result.then === 'function') {
      return Promise.resolve(result).then(function (value) { return value !== false; });
    }
    return result !== false;
  }

  function failModule(name, m, error) {
    setModuleState(m, 'failed');
    console.error('[DCP] init fail:', name, error);
  }

  function finishEarly(m, ok) {
    if (!ok) {
      m._earlyState = 'failed';
      setModuleState(m, 'failed');
      return false;
    }
    m._earlyState = 'ready';
    // early 只完成无 DOM 的一半；还有 initDOM/init 的模块必须等 DOM boot。
    if (typeof m.initDOM === 'function' || typeof m.init === 'function') setModuleState(m, 'idle');
    else setModuleState(m, 'ready');
    return true;
  }

  function initModule(name, early) {
    var m = DCP.modules[name];
    if (!m || !hasInitWork(m, early)) return true;
    if (!early && moduleState(m) === 'ready') return true;
    if (moduleState(m) === 'initializing') return false;

    setModuleState(m, 'initializing');
    var earlyCall = early || !!(m.initEarly && m._earlyState !== 'ready');
    var fn = earlyCall ? m.initEarly : (typeof m.initDOM === 'function' ? m.initDOM : m.init);
    var result;
    try {
      result = invoke(m, fn);
    } catch (e) {
      if (earlyCall) {
        console.error('[DCP] early init fail:', name, e);
        return finishEarly(m, false);
      }
      failModule(name, m, e);
      return false;
    }
    if (result && typeof result.then === 'function') {
      return result.then(function (ok) {
        return earlyCall ? finishEarly(m, ok) : settleDom(m, ok);
      }, function (e) {
        if (earlyCall) {
          console.error('[DCP] early init fail:', name, e);
          return finishEarly(m, false);
        }
        failModule(name, m, e);
        return false;
      });
    }
    return earlyCall ? finishEarly(m, result) : settleDom(m, result);
  }

  function settleDom(m, ok) {
    if (ok) setModuleState(m, 'ready');
    else setModuleState(m, 'idle');
    return ok;
  }

  function pendingNames() {
    return order.filter(function (name) {
      var m = DCP.modules[name];
      if (!m) return false;
      if (moduleState(m) === 'ready') return false;
      return hasInitWork(m, false);
    });
  }

  function ensureRetry() {
    if (!lifecycle.booted || !pendingNames().length) {
      lifecycle._retryDelay = lifecycle.RETRY_BASE_MS;
      return;
    }
    if (lifecycle._retryTimer) return;
    var delay = lifecycle._retryDelay;
    lifecycle._retryDelay = Math.min(lifecycle.RETRY_MAX_MS, delay * 2);
    lifecycle._retryTimer = setTimeout(function () {
      lifecycle._retryTimer = null;
      retryPending(false);
    }, delay);
  }

  function retryPending(fromMutation) {
    if (!lifecycle.booted) return;
    var names = pendingNames();
    if (!names.length) {
      lifecycle._retryDelay = lifecycle.RETRY_BASE_MS;
      return;
    }
    if (fromMutation && lifecycle._retryTimer) clearTimeout(lifecycle._retryTimer);
    lifecycle._retryTimer = null;
    var results = names.map(function (name) { return initModule(name, false); });
    Promise.all(results).then(ensureRetry, ensureRetry);
  }

  function scheduleDomRetry() {
    if (!lifecycle.booted) return;
    if (lifecycle._domSchedule) lifecycle._domSchedule.cancel();
    var delay = Math.min(150, Math.max(25, lifecycle._retryDelay / 2));
    lifecycle._domSchedule = DCP.ui && typeof DCP.ui.debounce === 'function'
      ? DCP.ui.debounce(function () { retryPending(true); }, delay)
      : Utils.debounce(function () { retryPending(true); }, delay);
    lifecycle._domSchedule();
  }

  function bindDomRetry() {
    if (lifecycle._observer || typeof MutationObserver === 'undefined') return;
    var target = document.body || document.documentElement;
    if (!target) return;
    var options = {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'aria-current']
    };
    if (DCP.ui && typeof DCP.ui.observeRelevant === 'function') {
      lifecycle._observer = DCP.ui.observeRelevant(target, scheduleDomRetry, options);
    } else {
      lifecycle._observer = new MutationObserver(scheduleDomRetry);
      lifecycle._observer.observe(target, options);
    }
  }

  function boot() {
    if (lifecycle.booted) return;
    lifecycle.booted = true;
    bindDomRetry();
    order.forEach(function (name) { initModule(name, false); });
    if (!lifecycle.readyEmitted) {
      lifecycle.readyEmitted = true;
      DCP.emit('dcp:ready');
      console.log('%c[DeepSeek Chat-Demo Plus] v' + DCP.version + ' loaded', 'color:#3b6cf6');
    }
    ensureRetry();
  }

  DCP.lifecycle = lifecycle;
  lifecycle.state = function (name) { return moduleState(DCP.modules[name]); };
  lifecycle.initModule = initModule;
  lifecycle.retryPending = retryPending;
  lifecycle.boot = boot;

  // document-start：先装 fetch 包装器等无 DOM 依赖能力，再等官方 DOM。
  order.forEach(function (name) {
    var m = DCP.modules[name];
    if (m && typeof m.initEarly === 'function') {
      var ok = initModule(name, true);
      if (ok && typeof ok.then === 'function') {
        ok.then(function (ready) { if (ready) m._earlyState = 'ready'; }, function () {});
      } else if (ok) {
        m._earlyState = 'ready';
      }
    }
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
