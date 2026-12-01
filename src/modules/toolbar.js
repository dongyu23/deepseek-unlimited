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

  // 含发送按钮的容器优先：官方 .functionRow-xxx 下有左右两组，左组
  // .toggles-xxx（深度思考/智能搜索，flex:1）比整行更小，旧排序会把它当工具条，
  // 占用环/速率读数被 append 到它末尾、落到整行正中（2026-12-01 无头实测）。
  // 两组都有开关标签，唯一可靠的区别是右组才有发送按钮
  compare: function (a, b) {
    var sa = this.size(a), sb = this.size(b);
    var sendA = this.findSendButton(a) ? 1 : 0, sendB = this.findSendButton(b) ? 1 : 0;
    if (sendA !== sendB) return sendB - sendA;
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
   * 占用环 / 速率读数要贴在语音按钮左侧。官方工具条左右两组都可能带
   * flex:1，把控件插在 bar 的直接子级会让它落到整行正中
   * （2026-12-01 实测：tok/s 与占用环出现在「智能搜索」和麦克风之间）。
   * 正确做法是进到发送按钮所在的右侧按钮组内部、紧贴第一个按钮（语音按钮）。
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
    if (!bar) return null;
    // bar 里没有发送按钮（比如结构兜底选中了左侧开关组）：向上找最近的
    // 含发送按钮的祖先，最多 6 层且不越过 body。锚点解析本身会落回发送
    // 按钮所在的右侧按钮组内部，所以从哪一层祖先出发结果都一样
    var send = this.findSendButton(bar);
    var host = bar, depth = 0;
    while (!send && host && host.parentElement && host.parentElement !== document.body && depth < 6) {
      host = host.parentElement;
      send = this.findSendButton(host);
      depth++;
    }
    if (!send) return null;
    // 从发送按钮向上走：第一个「还含别的按钮」的容器就是右侧按钮组，
    // 此时 node 是发送按钮在该组里的包裹层——控件插在 node 前面
    var node = send;
    while (node && node.parentElement && node.parentElement !== host) {
      var parent = node.parentElement;
      var sibling = false;
      for (var i = 0; i < parent.children.length; i++) {
        var child = parent.children[i];
        if (child !== node && this.isButtonLike(child)) { sibling = true; break; }
      }
      if (sibling) return { parent: parent, ref: node };
      node = parent;
    }
    if (!node || node.parentElement !== host) return null;
    if (node === send) return { parent: host, ref: send };
    // 发送按钮的包裹层是 host 的直接子级且里面只有它：进包裹层内部紧贴发送按钮
    var inner = send;
    while (inner.parentElement && inner.parentElement !== node) inner = inner.parentElement;
    return { parent: node, ref: inner };
  },

  // 用户要求的落位：紧贴语音按钮左侧。右侧按钮组里第一个 button-like
  // 子级就是语音按钮（官网当前结构：right > [voice][attach][空 wrapper][send]）。
  // 找不到右侧组/语音按钮时退回 sendAnchor，至少仍贴近发送区
  voiceAnchor: function (bar) {
    if (!bar) return null;
    var send = this.findSendButton(bar);
    var host = bar, depth = 0;
    while (!send && host && host.parentElement && host.parentElement !== document.body && depth < 6) {
      host = host.parentElement;
      send = this.findSendButton(host);
      depth++;
    }
    if (!send) return this.sendAnchor(bar);
    // 从发送按钮向上找第一个「还有别的按钮」的容器，即右侧按钮组。
    // 不能把整行 functionRow 当右组：它的左组也含按钮，会误插到深度思考左边
    var node = send;
    while (node && node.parentElement && node.parentElement !== host && node.parentElement !== document.body) {
      var parent = node.parentElement;
      var hasSibling = false;
      for (var i = 0; i < parent.children.length; i++) {
        var child = parent.children[i];
        if (child !== node && this.isButtonLike(child)) { hasSibling = true; break; }
      }
      if (hasSibling) {
        for (var j = 0; j < parent.children.length; j++) {
          if (this.isButtonLike(parent.children[j])) return { parent: parent, ref: parent.children[j] };
        }
      }
      node = parent;
    }
    return this.sendAnchor(bar);
  }
};
DCP.modules.toolbar = Toolbar;
