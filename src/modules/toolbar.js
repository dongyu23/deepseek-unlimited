/* ============================================================
 * modules/toolbar：输入工具条定位
 *
 * 优先使用选择器候选链；结构兜底只接受“含思考/搜索开关、含按钮、不含
 * 输入框”的最小可见容器。中英文原生 label 都参与匹配。
 * ============================================================ */
var Toolbar = {
  LABELS: ['深度思考', 'Deep thinking', 'DeepThink', '智能搜索', '联网搜索', 'Search the web'],

  visible: function (el) {
    if (!el || !el.isConnected) return false;
    if (el.getClientRects && el.getClientRects().length) return true;
    if (typeof el.offsetParent !== 'undefined') return el.offsetParent !== null;
    return true;
  },

  hasButton: function (el) {
    return !!(el && DCP.qsa('button,[role="button"]', el).length);
  },

  containsTextarea: function (el, ta) {
    return !!(el && ta && el.contains && el.contains(ta));
  },

  isValid: function (el, ta) {
    if (!this.visible(el)) return false;
    if (el === document.body || el === document.documentElement) return false;
    if (this.containsTextarea(el, ta)) return false;
    return this.hasButton(el);
  },

  hasToolLabel: function (el) {
    if (!el) return false;
    if (UI.matchesLabel(el, this.LABELS, false)) return true;
    var buttons = DCP.qsa('button,[role="button"]', el);
    for (var i = 0; i < buttons.length; i++) {
      if (UI.matchesLabel(buttons[i], this.LABELS, false)) return true;
    }
    return false;
  },

  size: function (el) {
    var count = el.querySelectorAll ? el.querySelectorAll('*').length : 0;
    var direct = Array.prototype.some.call(el.children || [], function (child) {
      return child.tagName === 'BUTTON' || child.getAttribute('role') === 'button';
    });
    return { count: count, direct: direct };
  },

  compare: function (a, b) {
    var sa = this.size(a);
    var sb = this.size(b);
    if (sa.count !== sb.count) return sa.count - sb.count;
    if (sa.direct !== sb.direct) return sa.direct ? -1 : 1;
    return 0;
  },

  find: function () {
    var ta = DCP.qs('textarea');
    if (!ta) return null;

    var preferred = DCP.qsa('inputToolbar').filter(function (el) {
      return Toolbar.isValid(el, ta);
    });
    if (preferred.length) {
      preferred.sort(Toolbar.compare.bind(Toolbar));
      return preferred[0];
    }

    var candidates = [];
    var seen = new Set();
    function add(element) {
      if (!element || seen.has(element) || !Toolbar.isValid(element, ta)) return;
      if (!Toolbar.hasToolLabel(element)) return;
      var text = String(element.textContent || '').replace(/\s/g, '');
      if (text.length > 300) return;
      seen.add(element);
      candidates.push(element);
    }

    // 从原生 label 节点向上找，通常能直接命中开关所在的最小工具行。
    var labelNodes = DCP.qsa('button,[role="button"],span,div');
    for (var i = 0; i < labelNodes.length; i++) {
      var node = labelNodes[i];
      if (!UI.matchesLabel(node, this.LABELS, false)) continue;
      var current = node;
      var guard = 0;
      while (current && current !== document.body && guard++ < 8) {
        add(current);
        current = current.parentElement;
      }
    }

    // 最后做一次全页面小范围兜底。
    if (!candidates.length) {
      var divs = DCP.qsa('div,section');
      for (var j = 0; j < divs.length; j++) add(divs[j]);
    }
    if (!candidates.length) return null;
    candidates.sort(Toolbar.compare.bind(Toolbar));
    return candidates[0];
  },

  /* ---------- 发送区锚点 ----------
   * 占用环 / 速率读数要贴在发送按钮左侧。官方工具条左右两组都可能带
   * flex:1，把控件插在 bar 的直接子级会让它落到整行正中
   * （2026-12-01 实测：tok/s 与占用环出现在「智能搜索」和麦克风之间）。
   * 正确做法是进到发送按钮所在的右侧按钮组内部、紧贴发送按钮（的包裹层）。
   * 返回 { parent, ref }，调用方 parent.insertBefore(el, ref)；找不到返回 null。 */
  isButtonLike: function (el) {
    if (!el || el.nodeType !== 1) return false;
    return el.tagName === 'BUTTON' || el.getAttribute('role') === 'button' ||
      !!(el.querySelector && el.querySelector('button,[role="button"]'));
  },

  findSendButton: function (bar) {
    if (!bar || !bar.querySelector) return null;
    var preferred = (DCP.SEL && DCP.SEL.sendButton) || '';
    var hit = preferred ? bar.querySelector(preferred) : null;
    if (hit) return hit;
    return bar.querySelector('[class*="sendButton"],[class*="sendBtn"],[class*="SendButton"]');
  },

  sendAnchor: function (bar) {
    var send = this.findSendButton(bar);
    if (!send) return null;
    // 从发送按钮向上走：第一个「还含别的按钮」的容器就是右侧按钮组，
    // 此时 node 是发送按钮在该组里的包裹层——控件插在 node 前面
    var node = send;
    while (node && node.parentElement && node.parentElement !== bar) {
      var parent = node.parentElement;
      var sibling = false;
      for (var i = 0; i < parent.children.length; i++) {
        var child = parent.children[i];
        if (child !== node && this.isButtonLike(child)) { sibling = true; break; }
      }
      if (sibling) return { parent: parent, ref: node };
      node = parent;
    }
    if (!node || node.parentElement !== bar) return null;
    if (node === send) return { parent: bar, ref: send };
    // 发送按钮的包裹层是 bar 的直接子级且里面只有它：进包裹层内部紧贴发送按钮
    var inner = send;
    while (inner.parentElement && inner.parentElement !== node) inner = inner.parentElement;
    return { parent: node, ref: inner };
  }
};
DCP.modules.toolbar = Toolbar;
