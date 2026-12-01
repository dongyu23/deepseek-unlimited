/* ============================================================
 * modules/demobridge：chat-demo 换模型时的「原生工具桥接」
 *
 * 背景：demo 把端点/模型写死（api.deepseek.com + deepseek-flash），工具
 * （deepseek_web_search / deepseek_read_url）是 DeepSeek 服务端工具，
 * 与模型调用同在一个请求里。换成第三方端点后，第三方不认这些私有工具
 * 类型——于是把工具执行拆成「客户端工具循环」：
 *
 *   1. 出站改写（打第三方端点）：剥 DeepSeek 私有字段（tools/safety_check/
 *      title/thinking）、latest_reminder 私有角色折叠进 system、声明标准
 *      客户端工具（web_search/read_url）、system 追加工具使用规程；
 *   2. 第三方模型吐 tool_use → 用一次【极小请求】打 DeepSeek 官方端点
 *      （thinking enabled + 原生双工具声明，无历史无 system）→ DeepSeek
 *      后端原生执行深度搜索/读网页 → 原样剥出 server_tool_use /
 *      web_search_tool_result / web_fetch_tool_result / thinking 块；
 *   3. 这些块【原样转发】给 demo（id 天然满足 demo 的 id===tool_use_id
 *      硬约束，呈现 100% 原生）；腿产出的调研报告浓缩成 tool_result
 *      喂回第三方模型；
 *   4. 循环至模型不再调工具，合成 message_delta/message_stop
 *      收尾；最终轮文本实时流式转发（保原生打字机效果）；
 *   5. 会话起名：demo 官方行为是请求带 title:{enabled:true}、服务端在
 *      message_delta 里回 delta.title——第三方端点没这个能力，由起名腿补上
 *      （与主回答并行，见 runTitleLeg / runTitleLegModel）。来源可配
 *      （demoTitleSource）：deepseek=官方端点起名腿 / model=自定义模型
 *      提示词起名 / off=首条消息截断
 *
 * 实测依据（2026-11-17 三份全链路追踪）：
 *  - 极小请求完整复现原生深度搜索（11 次工具调用/50 结果/9 全文页）；
 *  - 原生历史自清洗（工具块不进后续请求）→ 本模块不做历史清洗；
 *  - demo 解析器规范见 modules/think.js 注释与 docs/dom-research.md。
 *
 * 端点=DeepSeek（含未配端点）时本模块不激活，走 demoapi 原样透传。
 * ============================================================ */
var DemoBridge = {
  LEG_TIMEOUT: 60000,
  // 会话身份只用于恢复历史和侧栏状态，不能阻塞官方加载态。IndexedDB 异常时
  // 最多等这么久，超时后先照常请求，后续解析成功再补发 sessionId。
  SESSION_WAIT_MS: 1200,
  SESSION_REFRESH_TIMEOUT_MS: 2500,
  // 主请求头、SSE idle、搜索接口正文都要有硬 deadline；超时必须取消底层
  // reader/fetch，不能留下永远挂起的 Promise。
  MAIN_HEADERS_TIMEOUT_MS: 30000,
  // 深度思考/工具调用前可能长时间没有 SSE 字节。45s 对研究类提问太短，
  // 2026-12-01 无头复现：message_start 后 46s 才继续也会被误判为断流。
  // 提高到 120s；真正挂死的请求仍由上层 fetch/用户停止收口
  PUMP_IDLE_TIMEOUT_MS: 120000,
  SEARCH_API_TIMEOUT_MS: 20000,
  FILE_WAIT_TIMEOUT_MS: 8000,
  PERSIST_RETRY_MS: 250,
  // 不再对腿报告设字符上限（2026-11-19 用户要求去掉）：搜索/读网页的完整内容
  // 原样作为 tool_result 喂回模型。代价是连续搜索时上下文涨得快——工具块不像
  // 官方端点那样被服务端清洗，会一直留在后续请求里（见模块头「本模块不做历史
  // 清洗」）。想要上限改回来只需把下面两处 slice 恢复
  DS_LEG_BASE: 'https://api.deepseek.com/anthropic/v1',

  // 自定义模型起名的系统提示词（source=model）。规则式写法参照 OpenWebUI
  // 默认标题模板与 Claude Code /rename：短、准确、跟随语言、只输出 JSON
  TITLE_SYSTEM_PROMPT: '你是会话标题生成器。根据用户给出的对话首条消息，生成一个简洁的会话标题。\n' +
    '规则：\n' +
    '- 不超过 12 个汉字或 6 个英文单词\n' +
    '- 准确概括主题，优先准确而非创意\n' +
    '- 使用该消息本身的语言\n' +
    '- 不要引号、书名号、emoji、句末标点\n' +
    '- 只输出一个 JSON 对象，不要任何解释：{"title":"标题"}',

  /* ---------- 激活判定 ---------- */
  active: function () {
    if (!DCP.config.get('demoCustom')) return false;   // 总开关关闭 = 完全官方逻辑
    var ep = (DCP.config.get('demoEndpoint') || '').trim();
    if (!ep) return false;
    var api = DCP.modules.demoApi;
    if (api && typeof api.isOfficialEndpoint === 'function' && api.isOfficialEndpoint(ep)) return false;
    var mode = DCP.config.get('demoBridge') || 'auto';
    return mode !== 'off';
  },

  // 原生 fetch（未经 demoapi 补丁）——桥接的出站请求（第三方端点 + DeepSeek 腿）
  // 必须走它，否则腿的 URL 会被 demoapi 的补丁改写成第三方端点
  nativeFetch: function () {
    return (DCP.modules.demoApi && DCP.modules.demoApi._origFetch) || window.fetch;
  },

  abortError: function () {
    try { return new DOMException('Aborted', 'AbortError'); }
    catch (e) { var err = new Error('Aborted'); err.name = 'AbortError'; return err; }
  },

  // 让一个 Promise 能被用户 abort 立即打断；底层 fetch 仍用自己的 signal，
  // 因此这里只负责“提前结束等待”，finally 中统一移除监听。
  raceAbort: function (promise, signal) {
    if (!signal) return Promise.resolve(promise);
    var self = this;
    return new Promise(function (resolve, reject) {
      var settled = false;
      function finish(fn, value) {
        if (settled) return;
        settled = true;
        try { signal.removeEventListener('abort', onAbort); } catch (e) {}
        fn(value);
      }
      function onAbort() { finish(reject, self.abortError()); }
      var alreadyAborted = !!signal.aborted;
      if (!alreadyAborted) {
        try { signal.addEventListener('abort', onAbort, { once: true }); } catch (e) {}
      }
      Promise.resolve(promise).then(function (v) { finish(resolve, v); }, function (e) { finish(reject, e); });
      if (alreadyAborted) onAbort();
    });
  },

  // 带可取消 timer 的 deadline。raceAbort 提前结束时必须 cancel()，否则一个
  // 已经不再被等待的 timeout 会把页面/测试进程白拖几十秒。
  withDeadline: function (promise, ms, message, onTimeout) {
    var self = this, timer = null, settled = false;
    var result = new Promise(function (resolve, reject) {
      timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        if (onTimeout) { try { onTimeout(); } catch (e) {} }
        reject(Utils.timeoutError(message));
      }, ms);
      Promise.resolve(promise).then(function (v) {
        if (settled) return;
        settled = true; clearTimeout(timer); resolve(v);
      }, function (e) {
        if (settled) return;
        settled = true; clearTimeout(timer); reject(e);
      });
    });
    result.cancel = function () { clearTimeout(timer); };
    return result;
  },

  // 主请求只等响应头；超时后 abort 内部 controller，并把 TimeoutError 留给
  // 统一 finalize 处理。使用内部 controller 可以避免“超时 abort 父 signal”
  // 把 TimeoutError 误染成用户 AbortError。
  fetchWithDeadline: function (url, init, ms) {
    var self = this;
    var controller = new AbortController();
    var parent = init && init.signal;
    var onParentAbort = function () { controller.abort(); };
    if (parent) {
      if (parent.aborted) controller.abort();
      else {
        try { parent.addEventListener('abort', onParentAbort, { once: true }); } catch (e) {}
      }
    }
    var fetchInit = Object.assign({}, init || {}, { signal: controller.signal });
    var operation = Promise.resolve().then(function () { return self.nativeFetch()(url, fetchInit); });
    var deadline = self.withDeadline(operation, ms, 'model response headers timed out', function () {
      controller.abort();
    });
    return self.raceAbort(deadline, parent).finally(function () {
      deadline.cancel();
      if (parent) { try { parent.removeEventListener('abort', onParentAbort); } catch (e) {} }
    });
  },

  // 出站头：只发最小必要集，绝不照抄页面原始头。
  // 2026-11-18 实测（StepFun）：页面请求自带 anthropic-version、x-ds-trace-id
  // 和一个小写 content-type，桥接原先连它们一起转发——而这些头不在 StepFun 的
  // CORS allow-headers 里，浏览器预检直接失败、只报 TypeError: Failed to fetch，
  // 用户完全看不出是哪个头被拒。只发 Content-Type / Accept / Authorization
  // 三个头，同一条请求立刻 200。
  // Key 一律放 Authorization: Bearer：DeepSeek 文档原话「x-api-key 或
  // Authorization 任一种」、Anthropic 官方两个都收，而 Authorization 几乎在每个
  // 站点的 CORS allow-headers 里，x-api-key 经常不在（StepFun 就是）
  keyHeader: function () {
    // 第三方端点只接受用户显式配置的 Key；官方 Key 仅用于 DeepSeek 官方腿。
    var key = (DCP.config.get('demoKey') || '').trim();
    var h = { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' };
    if (key) h['Authorization'] = 'Bearer ' + key;
    return h;
  },

  /* ---------- 出站请求构造（第三方端点） ---------- */
  // 附件上传与 messages 请求是并行发生的：首次 buildOutbound 时 file_id 可能
  // 还没有正文/DataURL。主请求前按 ID 等附件缓存就绪，再重建一次 outbound。
  outboundFileIds: function (messages) {
    var ids = [], seen = Object.create(null);
    (messages || []).forEach(function (m) {
      if (!m || !Array.isArray(m.content)) return;
      m.content.forEach(function (block) {
        if (!block || (block.type !== 'document' && block.type !== 'image' && block.type !== 'file')) return;
        var src = block.source || {};
        var id = src.file_id || src.fileId;
        if (!id) return;
        id = String(id);
        if (seen[id]) return;
        seen[id] = true;
        ids.push(id);
      });
    });
    return ids;
  },

  attachmentError: function (name) {
    var error = new Error('附件「' + String(name || '未命名文件') + '」的原始数据不可用，请移除后重新添加附件再发送。');
    error.code = 'ATTACHMENT_BYTES_UNAVAILABLE';
    return error;
  },

  buildOutbound: function (body, origHeaders, options) {
    var self = this;
    options = options || {};
    var messages = [];
    var reminder = '';
    (body.messages || []).forEach(function (m) {
      if (m.role === 'latest_reminder') { reminder = typeof m.content === 'string' ? m.content : ''; return; }
      messages.push(m);
    });
    // 附件内联：页面上传文件后只拿到 file_id，而 DeepSeek 明确不支持下载原文件/
    // 解析结果（GET .../files/{id} 只回元数据、.../content 404，官方文档原话
    // 「上传的原始文件和解析结果都不支持下载」）——file_id 引用只有 DeepSeek 自己
    // 的模型认，第三方模型收到直接 400（StepFun 实测 document 报 input_invalid、
    // image 报 source.type must be url or base64，且 400 不带 CORS 头，浏览器只报
    // Failed to fetch）。
    //    document 块 → 能当文本读的换成文本块（上传时已按 file_id 记下正文）；
    //                  读不了的（PDF/Office）换成一行说明
    //    image    块 → 上传时读成 base64，这里换成 Anthropic 形状的 base64 块
    //                   （本地文件没有公网 URL，base64 是唯一能送进第三方模型的路）
    // 留着死引用只会让整条请求失败，转换/说明至少能让对话继续
    var fileTexts = (DCP.modules.demoApi && DCP.modules.demoApi._fileTexts) || {};
    messages = messages.map(function (m) {
      if (!Array.isArray(m.content)) return m;
      var changed = false;
      var blocks = m.content.map(function (c) {
        if (!c) return c;
        var src = c.source || {};
        var fileId = src.file_id || src.fileId || '';
        // 图片：DeepSeek 的 file 引用 → base64 内联。第三方端点只认 url/base64
        // （StepFun 实测报 source.type must be url or base64），本地文件又拿不到
        // 公网 URL，只能走 base64——上传时 demoapi 已把图像数据按 file_id 记下。
        if (c.type === 'image') {
          var ir = fileId ? fileTexts[fileId] : null;
          if (!DCP.config.get('demoMultimodal')) {
            changed = true;
            return { type: 'text', text: '【图片：' + ((ir && ir.name) || fileId || 'image') + '，当前模型不支持图片输入，已忽略】' };
          }
          if (fileId) {
            changed = true;
            var du = ir && ir.dataUrl;
            if (du && du.indexOf('base64,') !== -1) {
              var mt = ir.mediaType || du.slice(5, du.indexOf(';'));
              return { type: 'image', source: { type: 'base64', media_type: mt, data: du.slice(du.indexOf('base64,') + 7) } };
            }
            if (options.allowPendingAttachments) {
              return { type: 'text', text: '【图片：' + ((ir && ir.name) || fileId || 'image') + '，图像数据尚未读取完成，请重试发送】' };
            }
            throw self.attachmentError((ir && ir.name) || fileId);
          }
          if (src.type === 'base64') {
            var data = String(src.data || '');
            if (/^data:/i.test(data)) {
              var comma = data.indexOf(',');
              var mt = (data.slice(5, comma).match(/^([^;]+)/) || [])[1] || src.media_type || 'image/png';
              return { type: 'image', source: { type: 'base64', media_type: mt, data: data.slice(comma + 1) } };
            }
            return { type: 'image', source: { type: 'base64', media_type: src.media_type || src.mediaType || 'image/png', data: data } };
          }
          throw self.attachmentError(c.name || c.title || 'image');
        }
        if (c.type !== 'document' && c.type !== 'file') return c;
        if (!fileId) return c;
        changed = true;
        var rec = fileTexts[fileId];
        var nm = (rec && rec.name) || fileId || 'file';
        if (!rec) {
          if (options.allowPendingAttachments) {
            return { type: 'text', text: '【附件：' + nm + '，附件数据尚未读取完成，请重试发送】' };
          }
          throw self.attachmentError(nm);
        }
        if (typeof rec.text === 'string') {
          return { type: 'text', text: '【附件：' + nm + '】\n' + rec.text + (rec.truncated ? '\n（正文过长，已截断）' : '') };
        }
        return { type: 'text', text: '【附件：' + nm + '，当前模型无法读取该类型文件的内容，已忽略】' };
      }, self);
      return changed ? Object.assign({}, m, { content: blocks }) : m;
    });
    var system = typeof body.system === 'string' ? body.system : '';
    // 系统提示词：只删掉官方内置的 DeepSeek 自述（"该助手为DeepSeek，由深度
    // 求索公司创造。"）——换第三方模型时保留它，模型会在思维链里引用该句并
    // 自称 DeepSeek（2026-11-17 实测）。仅删除，不替换成任何自造人设；
    // 官方端点不走桥接，不受影响
    system = system.replace(/该助手为DeepSeek[^。]*。?/g, '').trim();
    if (reminder) {
      var p = reminder.split(',');
      system += '\n\n当前时间：' + (p[0] || '') + ' ' + (p[1] || '') + '；语言：' + (p[4] || '中文') + '；平台：' + (p[3] || 'Web') + '。';
    }
    // 官方“智能搜索”开关的真实语义在 request.tools 里：
    //   关闭 → 只有 deepseek_read_url（可读用户给出的链接，不能主动搜索）
    //   开启 → deepseek_read_url + deepseek_web_search
    // 桥接必须按这份清单映射，不能自行补 web_search，否则按钮关了仍会搜索。
    var officialTools = Array.isArray(body.tools) ? body.tools : [];
    var officialToolNames = officialTools.map(function (tool) { return tool && tool.name; });
    var allowSearch = officialToolNames.indexOf('deepseek_web_search') !== -1;
    var allowRead = officialToolNames.indexOf('deepseek_read_url') !== -1;
    var tools = [];
    if (allowSearch) {
      system += '\n\n你可以使用 web_search 工具搜索网页获取实时信息，结果会以 tool_result 返回。' +
        '需要最新或外部信息时先调用 web_search，不要凭空回答。';
      if (allowRead) {
        system += '需要核实细节（日期、数字、原文表述）时，再用 read_url 读取搜索结果中的网页全文。';
      }
      system += 'web_search 的参数没有固定搭配，请按当前任务自主选择、灵活组合。';
      var searchLimit = String(DCP.config.get('demoSearchLimit') || 'unlimited');
      if (searchLimit === '1' || searchLimit === '2') {
        system += '同一轮回答中 web_search 不超过 ' + searchLimit + ' 次，尽量一次搜准。';
      } else {
        system += '同一轮回答中的 web_search 次数不限制，可按任务需要持续检索。';
      }
      tools.push({ name: 'web_search',
        description: '搜索网页获取实时信息，返回标题/链接/摘要列表。需要最新或外部信息时先用本工具。' +
          'query 支持站点限定、排除、精确匹配、语言与时间范围等搜索语法，可按任务需要自主组合。',
        input_schema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索词，1~128 个字符，可按任务需要组合使用支持的搜索语法' },
            count: { type: 'integer', description: '返回条数，1~50。条数不影响费用，可按需选择' },
            need_content: { type: 'boolean', description: '是否在结果中返回网页正文，默认 false。需要引用原文细节时设 true' },
            ori_question: { type: 'string', description: '触发本次搜索的用户原始问题，1~128 字符，能帮助搜索服务理解意图' }
          },
          required: ['query']
        } });
    }
    if (allowRead) {
      if (!allowSearch) {
        system += '\n\n你可以使用 read_url 工具读取用户提供的网页全文。只有用户给出链接或明确要求读取网页时才调用，不要主动搜索或编造链接。';
      }
      tools.push({ name: 'read_url', description: '读取指定网页的全文内容。搜索结果里需要核实细节（日期、数字、原文表述）时，用本工具打开对应链接。',
        input_schema: { type: 'object', properties: { url: { type: 'string', description: '网页 URL' } }, required: ['url'] } });
    }
    if (tools.length) system += '调用工具前不要输出面向用户的文本。';
    var out = {
      model: (DCP.config.get('demoModel') || '').trim() || body.model,
      max_tokens: 8192,
      stream: true,
      system: system,
      messages: messages
    };
    if (tools.length) out.tools = tools;
    // 官方 demo 的思考开关是请求字段，不是 UI 状态。开启时官方发
    // {type:'enabled'}，关闭时也会显式发 {type:'disabled'}——不能省略，否则
    // 某些第三方端点会按自己的默认值重新开启思考。这里原样透传官方字段。
    if (body.thinking === true) out.thinking = { type: 'enabled' };
    else if (body.thinking && typeof body.thinking === 'object') out.thinking = body.thinking;
    return { url: this.normUrl((DCP.config.get('demoEndpoint') || '').trim()), headers: this.keyHeader(origHeaders), body: out };
  },

  // 端点 URL 归一。三种填法都要认（2026-11-18 实测：StepFun 官方文档给的 Base
  // URL 就是第一种「只到 /step_plan」，旧代码只会补 /messages，于是被补成
  // .../step_plan/messages——真实地址是 .../step_plan/v1/messages，直接 404；
  // 而 StepFun 的 404 不带 CORS 头，浏览器只报 Failed to fetch，用户完全看不出
  // 是地址填错了）：
  //   ① 完整地址  .../v1/messages                        → 原样用
  //   ② 到版本号  .../v1                                 → 补 /messages
  //   ③ 只给 base https://api.stepfun.com/step_plan      → 补 /v1/messages（Anthropic 约定）
  normUrl: function (ep) {
    ep = String(ep || '').replace(/\/+$/, '');
    if (!ep) return '';
    if (/\/messages$/.test(ep)) return ep;
    if (/\/v\d+$/.test(ep)) return ep + '/messages';
    return ep + '/v1/messages';
  },

  /* ---------- SSE 工具 ---------- */
  sseEvent: function (type, obj) {
    return 'event: ' + type + '\ndata: ' + JSON.stringify(obj) + '\n\n';
  },

  /* ---------- usage 归一 ----------
   * Anthropic 协议：input_tokens 是未命中缓存的输入，cache_read/creation 是
   * 缓存部分，三者相加才是本次请求的上下文占用。不少 Anthropic 兼容层
   * （OpenAI 风格转写）仍透出 prompt_tokens / completion_tokens，而且
   * prompt_tokens 已含缓存命中部分——直接当 input_tokens 再加上
   * prompt_cache_hit_tokens 会把命中部分算两遍。这里统一换算成 Anthropic 口径：
   * input_tokens = prompt_tokens - 命中，cache_read = 命中。
   * 没有命中字段时 input_tokens = prompt_tokens。 */
  USAGE_KEYS: ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'],
  CACHE_HIT_ALIASES: ['cache_read_input_tokens', 'prompt_cache_hit_tokens', 'cached_tokens'],
  normalizeUsage: function (u) {
    var out = null;
    function put(key, value) {
      if (typeof value !== 'number' || !isFinite(value) || value < 0) return;
      out = out || {};
      out[key] = value;
    }
    if (!u || typeof u !== 'object') return out;
    var prompt = typeof u.prompt_tokens === 'number' ? u.prompt_tokens
      : (typeof u.input_tokens === 'number' ? u.input_tokens : null);
    var hit = 0, hitKey = '';
    for (var i = 0; i < this.CACHE_HIT_ALIASES.length; i++) {
      if (typeof u[this.CACHE_HIT_ALIASES[i]] === 'number') { hit = u[hitKey = this.CACHE_HIT_ALIASES[i]]; break; }
    }
    if (prompt != null) {
      // OpenAI 口径（prompt_tokens 含命中）才扣减；Anthropic 的 input_tokens 本身就不含
      var inclusive = typeof u.prompt_tokens === 'number' && hitKey && hitKey !== 'cache_read_input_tokens';
      put('input_tokens', inclusive ? Math.max(0, prompt - hit) : prompt);
    }
    put('output_tokens', typeof u.output_tokens === 'number' ? u.output_tokens : u.completion_tokens);
    put('cache_creation_input_tokens', u.cache_creation_input_tokens);
    // 只有端点真的给了命中字段才写入，避免凭空造出 0 让空 usage 变成「有值」
    if (u.cache_read_input_tokens != null) put('cache_read_input_tokens', u.cache_read_input_tokens);
    else if (hitKey) put('cache_read_input_tokens', hit);
    return out;
  },
  // 按字段合并到 target：0 不覆盖已有值，正值以较大者为准（协议内累计量单调）
  mergeUsage: function (target, u) {
    var norm = this.normalizeUsage(u);
    if (!norm) return target;
    target = target || {};
    for (var i = 0; i < this.USAGE_KEYS.length; i++) {
      var k = this.USAGE_KEYS[i];
      if (typeof norm[k] === 'number' && norm[k] > (Number(target[k]) || 0)) target[k] = norm[k];
    }
    return target;
  },

  // Anthropic 兼容层的结束原因口径并不统一：Anthropic 用 stop_reason，
  // OpenAI 转写层常用 finish_reason。统一映射回官方 demo 认识的 stop_reason
  normalizeStopReason: function (value) {
    if (value == null || value === '') return null;
    var v = String(value).toLowerCase();
    if (v === 'end_turn' || v === 'stop' || v === 'stop_sequence' || v === 'completed') return 'end_turn';
    if (v === 'max_tokens' || v === 'length' || v === 'model_context_window_exceeded') return 'max_tokens';
    if (v === 'tool_use' || v === 'tool_calls' || v === 'function_call') return 'tool_use';
    if (v === 'refusal' || v === 'content_filter') return 'refusal';
    return null;
  },

  // 通用 SSE 读取器：逐事件回调；返回累积的块/usage/stop_reason。
  // 兼容 LF / CRLF / CR、多行 data:、无空行结尾的 EOF 残事件；阻塞和中止
  // 都会向调用方抛出，由主流程统一转成 error 事件并关闭流。
  pump: function (stream, onEvent, signal) {
    if (!stream || typeof stream.getReader !== 'function') {
      return Promise.reject(new Error('response stream unavailable'));
    }
    var self = this;
    var reader = stream.getReader();
    var dec = new TextDecoder();
    var buf = '', pendingCR = false, terminal = false, sawEOF = false, readDeadline = null;
    function normalizeChunk(text, final) {
      var out = '';
      for (var i = 0; i < text.length; i++) {
        var ch = text[i];
        if (pendingCR) {
          pendingCR = false;
          out += '\n';
          if (ch === '\n') continue;
        }
        if (ch === '\r') pendingCR = true;
        else out += ch;
      }
      if (final && pendingCR) { pendingCR = false; out += '\n'; }
      return out;
    }
    function dispatch(raw) {
      var dataLines = [];
      var lines = raw.split('\n');
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (!line || line[0] === ':') continue;
        var colon = line.indexOf(':');
        var field = colon < 0 ? line : line.slice(0, colon);
        var value = colon < 0 ? '' : line.slice(colon + 1);
        if (value[0] === ' ') value = value.slice(1);
        if (field === 'data') dataLines.push(value);
      }
      if (!dataLines.length) return;
      var data = dataLines.join('\n');
      if (data === '[DONE]') { terminal = true; return; }
      var j = null;
      try { j = JSON.parse(data); } catch (e) { throw new Error('模型响应包含无效的 SSE 数据'); }
      if (j.type === 'error' || (j.error && j.error.message)) {
        throw new Error((j.error && j.error.message) || 'stream error');
      }
      onEvent(j);
      if (j.type === 'message_stop') terminal = true;
    }
    function drain(final) {
      var idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        var ev = buf.slice(0, idx); buf = buf.slice(idx + 2);
        dispatch(ev);
        if (terminal) { buf = ''; break; }
      }
      if (final && buf && !terminal) { dispatch(buf); buf = ''; }
    }
    return (async function () {
      try {
        while (!terminal) {
          if (signal && signal.aborted) throw self.abortError();
          var readPromise = reader.read();
          if (self.PUMP_IDLE_TIMEOUT_MS > 0) {
            readDeadline = self.withDeadline(readPromise, self.PUMP_IDLE_TIMEOUT_MS, 'model stream idle timeout');
            readPromise = readDeadline;
          }
          var r;
          try { r = await self.raceAbort(readPromise, signal); }
          finally { if (readDeadline) { readDeadline.cancel(); readDeadline = null; } }
          if (r.done) { sawEOF = true; break; }
          buf += normalizeChunk(dec.decode(r.value, { stream: true }), false);
          drain(false);
        }
        if (!terminal) {
          buf += normalizeChunk(dec.decode(), true);
          drain(true);
        }
      } finally {
        // message_stop / [DONE] / error / timeout / abort 都不能把 reader 留在
        // 上游。cancel() 可能自身不返回，但不阻塞主流程。
        if (!sawEOF) { try { Utils.cancelReader(reader); } catch (e) {} }
        try { reader.releaseLock(); } catch (e) {}
      }
    })();
  },

  /* ---------- DeepSeek 极小搜索腿 ---------- */
  // 返回 {blocks:[...原生工具/思考块...], text:腿的报告, usage}
  /* ---------- DeepSeek 独立搜索腿（searchapi 模式：只付搜索费） ---------- */
  // 直调 POST https://api.deepseek.com/v1/tools/search（Bearer 鉴权，用页面里
  // 同一把 DeepSeek Key），不发起模型对话——没有模型 token 费，只按次计搜索
  // 费（$0.75/1000 次，空结果不计费）。结果按 demo 解析器规范合成原生形状的
  // server_tool_use / web_search_tool_result 块转发，界面呈现与 native 一致
  runLegSearchApi: function (toolName, toolInput, dsKey, push, nextIdx, signal, toolId, roundIndex) {
    var self = this;
    if (signal && signal.aborted) return Promise.reject(self.abortError());
    var isRead = toolName === 'read_url';
    var ti = toolInput || {};
    var q = isRead ? String(ti.url || '') : String(ti.query || '').slice(0, 128);
    if (!q) return Promise.reject(new Error('empty input'));
    // count：按模型给的走，夹在 API 允许的 1~50；按次计费，多不加钱。
    var cnt = parseInt(ti.count, 10);
    if (!(cnt >= 1)) cnt = 10;
    if (cnt > 50) cnt = 50;
    // need_content：模型要正文才给（默认 false，此时 API 的 content 恒为空串）
    var wantContent = ti.need_content === true;
    // ori_question：模型没传就用会话首条用户消息兜底——官方文档说带上原始问题
    // 能改善查询理解（智能体内部的检索词往往是压缩过的关键词串）
    var oriQ = String(ti.ori_question || self._firstUser || '').replace(/\s+/g, ' ').trim().slice(0, 128);
    var ac = new AbortController();
    var onAbort = function () { ac.abort(); };
    if (signal) {
      try { signal.addEventListener('abort', onAbort, { once: true }); } catch (e) {}
    }
    var url = isRead ? 'https://api.deepseek.com/v1/tools/fetch' : 'https://api.deepseek.com/v1/tools/search';
    var reqBody = isRead ? { url: q }
      : { query: q, count: cnt, need_content: wantContent, ori_question: oriQ || null };
    // 超时覆盖 fetch、响应头和 resp.json()/resp.text() 整个正文读取。旧实现
    // 在拿到响应头时就 clearTimeout，正文卡住会让工具腿永远挂起。
    var operation = Promise.resolve().then(function () {
      return self.nativeFetch()(url, {
        method: 'POST', signal: ac.signal,
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + dsKey },
        body: JSON.stringify(reqBody)
      });
    }).then(function (resp) {
      if (!resp.ok) {
        return resp.text().then(function (t) {
          throw new Error((isRead ? 'fetch' : 'search') + ' api http ' + resp.status + ': ' + String(t || '').slice(0, 120));
        });
      }
      return resp.json();
    });
    var deadline = self.withDeadline(operation, self.SEARCH_API_TIMEOUT_MS, 'search api timeout', function () {
      ac.abort();
    });
    return self.raceAbort(deadline, signal).then(function (j) {
      var id = 'srvtoolu_sa_' + Math.random().toString(36).slice(2, 10);
      var i1 = nextIdx(), i2 = nextIdx();
      // 官方 demo 对普通 search 按整个 assistant 消息全局合并；桥接的多轮
      // 客户端工具循环因此会显示成一张卡。首轮保持 search，后续轮次用官方
      // 允许的 deep_search，让每轮形成独立步骤。
      var resultKind = roundIndex > 0 ? 'deep_search' : 'search';
      var toolResultText;
      var bridgeMeta = {
        bridge_tool_name: toolName,
        bridge_tool_input: toolInput,
        bridge_tool_id: toolId
      };
      if (isRead) {
        // 读网页：open_page 动作块 + web_fetch_tool_result（content 为单对象）
        var title = (j && j.title) || q;
        var content = (j && j.content) || '';
        toolResultText = (title ? title + '\n' : '') + String(content);
        push(self.sseEvent('content_block_start', { type: 'content_block_start', index: i1,
          content_block: Object.assign({ type: 'server_tool_use', id: id, name: 'deepseek_read_url', kind: 'read_link',
            input: { action: 'open_page', url: q } }, bridgeMeta) }));
        push(self.sseEvent('content_block_stop', { type: 'content_block_stop', index: i1 }));
        push(self.sseEvent('content_block_start', { type: 'content_block_start', index: i2,
          content_block: Object.assign({ type: 'web_fetch_tool_result', tool_use_id: id, kind: 'read_link',
            content: { type: 'web_fetch_result', url: q, content: { title: title }, published_at: '' } },
            { bridge_tool_result: toolResultText }) }));
        push(self.sseEvent('content_block_stop', { type: 'content_block_stop', index: i2 }));
      } else {
        var results = (j && j.results) || [];
        // 喂回模型的文本：默认只给标题/URL/摘要（snippet 给人看、summary 给模型读），
        // 模型显式要正文（need_content）时把 content 也带上。先算文本，再原样
        // 附到官方结果块里，下次中断恢复无需再猜或截断。
        toolResultText = results.slice(0, cnt).map(function (r, i) {
          var s = (i + 1) + '. ' + (r.title || '') + '\n' + (r.url || '') + '\n' + (r.snippet || r.summary || '');
          if (wantContent && r.content) s += '\n' + String(r.content);
          return s;
        }).join('\n\n') || '（未搜索到结果）';
        push(self.sseEvent('content_block_start', { type: 'content_block_start', index: i1,
          content_block: Object.assign({ type: 'server_tool_use', id: id, name: 'deepseek_web_search', kind: resultKind,
            input: { action: 'search', queries: [q] } }, bridgeMeta) }));
        push(self.sseEvent('content_block_stop', { type: 'content_block_stop', index: i1 }));
        push(self.sseEvent('content_block_start', { type: 'content_block_start', index: i2,
          content_block: Object.assign({ type: 'web_search_tool_result', tool_use_id: id, kind: resultKind,
            content: results.slice(0, cnt).map(function (r) {
              return { type: 'web_search_result', title: r.title || '', url: r.url || '',
                snippet: r.snippet || r.summary || '', site_name: r.site_name || '',
                site_icon: r.site_icon || '', page_age: r.date || '' };
            }) }, { bridge_tool_result: toolResultText }) }));
        push(self.sseEvent('content_block_stop', { type: 'content_block_stop', index: i2 }));
      }
      return { text: toolResultText };
    }).finally(function () {
      deadline.cancel();
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch (e) {} }
    });
  },

  /* ---------- 极小起名腿（补官方页的 title:{enabled:true} 通道） ---------- */
  // demo 页官方行为：请求带 title:{enabled:true}（仅会话还没标题时），服务端
  // 在同一次流式响应的 message_delta 里回 delta.title，侧边栏直接采用。第三方
  // 端点不认这个字段、不会回标题——故桥接补一条极小 DeepSeek 腿：同样的
  // title:{enabled:true} + 首条用户消息打官方端点，把服务端生成的标题按官方
  // 同一条通道（message_delta.delta.title）转发给 demo。成本约 55 in/16 out
  // token（≈$0.001）；腿与主回答并行发起，延迟被主回答掩盖。失败时退回首条
  // 消息截断（桥接此前行为）
  runTitleLeg: function (firstUser, dsKey, signal) {
    var self = this;
    var ac = new AbortController();
    var timer = setTimeout(function () { ac.abort(); }, 15000);
    if (signal) signal.addEventListener('abort', function () { ac.abort(); }, { once: true });
    var title = '';
    var body = {
      model: 'deepseek-flash', stream: true, max_tokens: 32,
      system: '该助手为DeepSeek，由深度求索公司创造。',
      messages: [{ role: 'user', content: String(firstUser).replace(/\s+/g, ' ').trim().slice(0, 500) }],
      title: { enabled: true }
    };
    return this.nativeFetch()(this.DS_LEG_BASE + '/messages', {
      method: 'POST', signal: ac.signal,
      headers: { 'Content-Type': 'application/json', 'x-api-key': dsKey, 'Accept': 'text/event-stream' },
      body: JSON.stringify(body)
    }).then(function (resp) {
      if (!resp.ok) throw new Error('title leg http ' + resp.status);
      return self.pump(resp.body, function (j) {
        if (j.type === 'message_delta' && j.delta && j.delta.title) title = String(j.delta.title).trim();
      }, ac.signal);
    }).then(function () {
      clearTimeout(timer);
      return title.slice(0, 30);
    }).catch(function (e) {
      clearTimeout(timer);
      throw e;
    });
  },

  /* ---------- 首条用户消息的可读文本 ----------
   * 一条 user 消息的 content 可能是字符串，也可能是块数组——粘贴大段文本触发
   * 「自动转 txt 附件」之后就是数组（document 块 + text 块）。起名腿、标题兜底、
   * 搜索腿的 ori_question 三处都要取这段文本，而早前只有搜索腿那份处理了数组、
   * 另两处只认字符串：粘贴 txt 之后 firstUser0 恒为空 → 起名腿根本不发起，
   * 兜底截断也取不到东西 → 侧边栏标题一直是空的或奇形怪状（2026-11-19 实测）。
   * 统一收敛到这一个函数。 */
  firstUserText: function (messages) {
    var ms = messages || [];
    var i, j, m, b;
    // 第一遍：跨消息找第一个有文字的 text 块（附件可能单独占一条消息，问题在下一条）
    for (i = 0; i < ms.length; i++) {
      m = ms[i];
      if (!m || m.role !== 'user') continue;
      if (typeof m.content === 'string') { if (m.content.trim()) return m.content; continue; }
      if (!Array.isArray(m.content)) continue;
      for (j = 0; j < m.content.length; j++) {
        b = m.content[j];
        if (b && b.type === 'text' && b.text && String(b.text).trim()) return String(b.text);
      }
    }
    // 第二遍：整段对话只有附件、一个文字块都没有（粘贴 txt 后直接发送）——
    // 用文件名顶一下，总比没有标题好
    for (i = 0; i < ms.length; i++) {
      m = ms[i];
      if (!m || m.role !== 'user' || !Array.isArray(m.content)) continue;
      for (j = 0; j < m.content.length; j++) {
        b = m.content[j];
        var nm = b && (b.title || b.name || (b.source && b.source.name));
        if (nm && String(nm).trim()) return String(nm);
      }
    }
    return '';
  },

  /* ---------- 起名来源（demoTitleSource） ---------- */
  // deepseek=起名腿打 DeepSeek 官方端点（title 参数，官方通道，约 $0.001/次）
  // model=当前自定义模型按提示词起名（费用走第三方端点，不经 DeepSeek）
  // off=不起名，退回首条消息截断
  titleSource: function () {
    var s = DCP.config.get('demoTitleSource');
    return (s === 'model' || s === 'off') ? s : 'deepseek';
  },

  // 自定义模型起名的输出清洗（LibreChat sanitizeTitle 同思路）：
  // 第三方模型不保证干净输出——推理模型可能把 <think> 吐进正文、可能包引号/
  // 代码围栏/寒暄。链路：剥思考 → 优先取 JSON 里的 title（围栏不挡匹配，
  // 顺序不能反）→ 没有 JSON 时按行挑（扔围栏、丢寒暄前缀与过长行）→ 去
  // 首尾包裹符号与句末标点 → 码点安全截断 → 空则返回 ''（交由上层兜底）
  cleanTitle: function (raw) {
    var t = String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
    var m = t.match(/"title"\s*:\s*"([^"]{1,60})"/);
    if (m) {
      t = m[1];
    } else {
      var j = t.match(/\{[\s\S]*\}/);
      if (j) { try { var o = JSON.parse(j[0]); if (o && o.title) t = String(o.title); } catch (e) {} }
      if (!m) {
        t = t.replace(/```[\s\S]*?```/g, ' ');
        var lines = t.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
        var pick = '';
        for (var i = 0; i < lines.length; i++) {
          var l = lines[i];
          if (/^(当然|好的|以下是|这是|根据|希望|标题|如下|为你)/.test(l)) continue;  // 寒暄前缀
          if (Array.from(l).length > 24) continue;                                   // 标题不会这么长
          pick = l; break;
        }
        t = pick || lines[0] || '';
      }
    }
    t = t.replace(/^["'`“”‘’「『\[\(【〔{]+/, '').replace(/["'`“”‘’」』\]\)】〕}.。.，,！!？?；;：:\s]+$/, '').trim();
    var cps = Array.from(t);
    if (cps.length > 30) t = cps.slice(0, 30).join('') + '…';
    return t.trim();
  },

  /* ---------- 极小起名腿：自定义模型（提示词起名） ---------- */
  // source=model 时用当前第三方端点起名：非流式单发。两个实测约束：
  // ① max_tokens 不能小——StepFun 实测 <256 返 HTTP 200 但 content 空串
  //    （见 stepfun-api-gotchas）；② step-5-preview 实测忽略
  //    thinking:{disabled}（响应仍只回 thinking 块），256 预算会被思考全吃光、
  //    文本块轮不到（stop_reason=max_tokens）→ 故取 1024（与设置里测试按钮
  //    同款，实测思考+文本都放得下）。URL/headers 复用主出站（已按
  // keyHeader 已统一处理 Key），不另起配置。与主回答并行发起，延迟被掩盖；
  //    失败/空结果退回首条消息截断。费用走第三方端点，不产生 DeepSeek 模型费
  runTitleLegModel: function (firstUser, outbound, signal) {
    var self = this;
    var ac = new AbortController();
    var timer = setTimeout(function () { ac.abort(); }, 15000);
    if (signal) signal.addEventListener('abort', function () { ac.abort(); }, { once: true });
    var body = {
      model: outbound.body.model,
      max_tokens: 1024,
      stream: false,
      thinking: { type: 'disabled' },
      system: this.TITLE_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: String(firstUser).replace(/\s+/g, ' ').trim().slice(0, 500) }]
    };
    return this.nativeFetch()(outbound.url, {
      method: 'POST', signal: ac.signal,
      headers: Object.assign({ 'Content-Type': 'application/json', 'Accept': 'application/json' }, outbound.headers),
      body: JSON.stringify(body)
    }).then(function (resp) {
      if (!resp.ok) throw new Error('title(model) http ' + resp.status);
      return resp.json();
    }).then(function (j) {
      clearTimeout(timer);
      var txt = (j.content || []).filter(function (b) { return b.type === 'text'; })
        .map(function (b) { return b.text || ''; }).join('');
      return self.cleanTitle(txt);
    }).catch(function (e) {
      clearTimeout(timer);
      throw e;
    });
  },

  runLeg: function (toolName, toolInput, dsKey, push, nextIdx, signal, toolId, roundIndex) {
    if ((DCP.config.get('demoToolMode') || 'native') === 'searchapi') {
      return this.runLegSearchApi(toolName, toolInput, dsKey, push, nextIdx, signal, toolId, roundIndex);
    }
    var self = this;
    if (signal && signal.aborted) return Promise.reject(self.abortError());
    var q = toolName === 'read_url' ? ('请读取并详细总结这个网页的内容：' + (toolInput.url || ''))
                                    : ('请深入调研以下问题，搜索并阅读相关网页，然后给出有据可查的结论：\n' + (toolInput.query || ''));
    var tools = toolName === 'read_url'
      ? [{ name: 'deepseek_read_url', type: 'deepseek_read_url' }]
      : [{ name: 'deepseek_read_url', type: 'deepseek_read_url' }, { name: 'deepseek_web_search', type: 'deepseek_web_search' }];
    var body = { model: 'deepseek-flash', stream: true, thinking: { type: 'enabled' }, max_tokens: 4096, tools: tools, messages: [{ role: 'user', content: q }] };
    var ac = new AbortController();
    var onAbort = function () { ac.abort(); };
    if (signal) {
      try { signal.addEventListener('abort', onAbort, { once: true }); } catch (e) {}
    }
    var operation = Promise.resolve().then(function () {
      return self.nativeFetch()(self.DS_LEG_BASE + '/messages', {
        method: 'POST', signal: ac.signal,
        headers: { 'Content-Type': 'application/json', 'x-api-key': dsKey, 'Accept': 'text/event-stream' },
        body: JSON.stringify(body)
      });
    }).then(function (resp) {
      if (!resp.ok) {
        return resp.text().then(function (t) { throw new Error('leg http ' + resp.status + ': ' + t.slice(0, 200)); });
      }
      var out = { blocks: [], text: '', usage: null };
      // 同主流程：input 类 usage 可能只在 message_start 给
      var mergeLegUsage = function (u) {
        if (!u) return;
        out.usage = out.usage || {};
        ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].forEach(function (k) {
          if (typeof u[k] === 'number' && (out.usage[k] == null || u[k] > 0)) out.usage[k] = u[k];
        });
      };
      return self.pump(resp.body, function (j) {
        if (j.type === 'message_start' && j.message) mergeLegUsage(j.message.usage);
        if (j.type === 'content_block_start') {
          var cb = j.content_block || {};
          var b = { index: nextIdx(), raw: cb, fwd: false };
          out.blocks.push(b);
          // 工具块与思考块原样转发 demo（id/kind/tool_use_id 保持腿内原值）；
          // 腿的报告文本不转发——它走 tool_result 喂回模型
          if (cb.type === 'server_tool_use' || cb.type === 'web_search_tool_result' ||
              cb.type === 'web_fetch_tool_result' || cb.type === 'thinking') {
            var fwdCb = cb;
            if (roundIndex > 0 && (cb.type === 'server_tool_use' || cb.type === 'web_search_tool_result')) {
              fwdCb = Object.assign({}, cb, { kind: 'deep_search' });
            }
            b.fwd = true;
            push(self.sseEvent('content_block_start', { type: 'content_block_start', index: b.index, content_block: fwdCb }));
          }
        } else if (j.type === 'content_block_delta') {
          var d = j.delta || {};
          var blk = out.blocks[out.blocks.length - 1];
          if (blk && blk.fwd && (d.type === 'thinking_delta' || d.type === 'signature_delta')) {
            push(self.sseEvent('content_block_delta', { type: 'content_block_delta', index: blk.index, delta: d }));
          }
          if (blk && blk.raw.type === 'text' && d.type === 'text_delta') out.text += d.text || '';
        } else if (j.type === 'content_block_stop') {
          var b2 = out.blocks[out.blocks.length - 1];
          if (b2 && b2.fwd) push(self.sseEvent('content_block_stop', { type: 'content_block_stop', index: b2.index }));
        } else if (j.type === 'message_delta') {
          mergeLegUsage(j.usage);
        }
      }, ac.signal).then(function () { return out; });
    });
    var deadline = self.withDeadline(operation, self.LEG_TIMEOUT, 'tool leg timeout', function () {
      ac.abort();
    });
    return self.raceAbort(deadline, signal).finally(function () {
      deadline.cancel();
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch (e) {} }
    });
  },

  /* ---------- 主流程 ---------- */
  intercept: async function (url, init, dsKey) {
    var self = this;
    var body = null;
    try { body = JSON.parse(init.body); } catch (e) { return null; }
    if (!body || !body.messages) return null;

    // 请求发起时固定 requestId / epoch / sessionId。后续 ctx/TPS 事件只携带
    // 这组身份；用户切会话后 DemoSearch.invalidateRequests() 会递增 epoch，
    // 上一请求的迟到事件直接丢弃，不再异步解析后覆盖新会话。
    var search = DCP.modules && DCP.modules.demoSearch;
    var requestStartedAt = Date.now();
    var requestCtx = search && typeof search.beginRequest === 'function'
      ? search.beginRequest()
      : { requestId: 'dcpr_local_' + Math.random().toString(36).slice(2), epoch: 0, sessionId: null, session: Promise.resolve(null) };
    // bridgeMessageId 在第一条 message_start 之前同步生成；official assistant id
    // 由 IndexedDB 中的占位符异步补获，绝不能为了等它而推迟首条事件。
    requestCtx.bridgeMessageId = requestCtx.bridgeMessageId || ('msg_bridge_' + Math.random().toString(36).slice(2, 10));
    requestCtx.assistantMessageId = requestCtx.assistantMessageId || null;
    requestCtx.persistRevision = Number(requestCtx.persistRevision) || 0;
    requestCtx.persistQueue = requestCtx.persistQueue || Promise.resolve();
    var requestSessionId = requestCtx && requestCtx.sessionId || null;
    var requestActive = true;
    var eventMeta = function (extra) {
      return Object.assign({
        requestId: requestCtx && requestCtx.requestId || '',
        sessionId: requestSessionId,
        epoch: requestCtx && requestCtx.epoch,
        bridgeMessageId: requestCtx && requestCtx.bridgeMessageId || '',
        assistantMessageId: requestCtx && requestCtx.assistantMessageId || null
      }, extra || {});
    };
    var captureAssistant = function (s) {
      if (!requestCtx || !s || !search || typeof search.captureBridgeAssistantId !== 'function') return;
      search.captureBridgeAssistantId(requestCtx, s, body.messages);
    };
    var endRequest = function () {
      requestActive = false;
      if (search && typeof search.finishRequest === 'function' && requestCtx) search.finishRequest(requestCtx.requestId);
    };
    // 会话解析在后台完成；首条消息的 IndexedDB 往往晚于请求落盘，解析成功后
    // 只补发一次 generating，让侧栏/跨标签把转圈挂到正确会话，不重新绑定旧请求。
    if (requestCtx && requestCtx.session && typeof requestCtx.session.then === 'function') {
      requestCtx.session.then(function (s) {
        if ((!requestActive && !persistDirty) || !s || !s.id) return;
        var resolvedNewSession = !requestSessionId;
        if (resolvedNewSession) requestSessionId = s.id;
        captureAssistant(s);
        if (resolvedNewSession) DCP.emit('session:activity', eventMeta({ state: 'generating' }));
      }, function () {});
    }
    var waitRequestSession = function () {
      if (!requestCtx || !requestCtx.session || typeof requestCtx.session.then !== 'function') return Promise.resolve(null);
      return new Promise(function (resolve) {
        var settled = false;
        var done = function (s) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (ac && ac.signal) ac.signal.removeEventListener('abort', onAbort);
          resolve(s || null);
        };
        var onAbort = function () { done(null); };
        var timer = setTimeout(function () { done(null); }, self.SESSION_WAIT_MS);
        if (ac && ac.signal) {
          if (ac.signal.aborted) onAbort();
          else ac.signal.addEventListener('abort', onAbort, { once: true });
        }
        requestCtx.session.then(done, function () { done(null); });
      });
    };

    /* ---------- 实时速率（按整个请求累计） ----------
     * 以前每轮从头重算，多轮工具循环里数字先跳高再往下走、每换一轮重来一遍；
     * 实时值又是按字数估的，轮末拿到接口 usage 才换成精确值，两个口径对不上，
     * 收尾时猛跳一下（实测 196 → 108）。现在：
     *  - 按整个请求累计：已结束的轮用接口 usage 的精确 output_tokens，在途的
     *    这一轮优先也用精确值——StepFun 这类端点每个 delta 上都带累计
     *    usage.output_tokens（2026-11-24 抓原始流确认）；端点不带才退回按字数
     *    估算。两者加总除以累计生成用时（不含工具腿等待）；
     *  - 显示值向目标值指数逼近（时间常数 0.45s）：目标缓变时基本跟手，遇到
     *    估算值被精确值替换这类阶跃则平滑过渡；
     *  - 计时器按请求走，工具腿等待期间也继续发，显示值才能走完这段过渡。 */
    var tps = {
      authTokens: 0,      // 已结束各轮的输出 token 之和
      authExact: true,    // 上述是否全部来自接口 usage
      genTime: 0,         // 已结束各轮的生成用时之和（秒）
      liveTokens: 0,      // 在途这一轮按字数估的 token
      liveAuth: 0,        // 在途这一轮接口回的累计 output_tokens
      liveTrusted: false, // liveAuth 可否当精确值用（见 pump 回调里的采信规则）
      roundStart: 0,      // 在途这一轮的起点；0 = 当前不在生成中
      shown: 0, hasShown: false, lastTick: 0, lastEmit: 0, timer: null
    };
    // 在途这一轮的精确输出量：接口给了就用，没给返回 0（调用方退回估算值）
    var tpsLiveExact = function () { return tps.liveTrusted ? tps.liveAuth : 0; };
    var tpsTarget = function () {
      var exact = tpsLiveExact();
      var live = exact > 0 ? exact : tps.liveTokens;
      var elapsed = tps.genTime + (tps.roundStart ? (performance.now() - tps.roundStart) / 1000 : 0);
      var tokens = tps.authTokens + live;
      if (!(elapsed > 0) || !(tokens > 0)) return null;
      return {
        tps: tokens / elapsed, tokens: tokens, elapsed: elapsed,
        // 工具腿等待期间没有在途轮：已结束各轮全是精确值，这个数就是精确的
        estimated: !(tps.authExact && (!tps.roundStart || exact > 0))
      };
    };
    var tpsEmit = function (force) {
      var t = tpsTarget();
      if (!t) return;
      var now = performance.now();
      if (!tps.hasShown) { tps.shown = t.tps; tps.hasShown = true; }
      else if (now > tps.lastTick) {
        tps.shown += (t.tps - tps.shown) * (1 - Math.exp(-(now - tps.lastTick) / 450));
      }
      tps.lastTick = now;
      if (!force && now - tps.lastEmit < 200) return;
      tps.lastEmit = now;
      // tps 是平滑后的显示值；tokens / elapsed 是真实累计量（浮层提示用）
      DCP.emit('tps:update', eventMeta({ tps: tps.shown, tokens: t.tokens, elapsed: t.elapsed, estimated: t.estimated }));
    };
    // 一轮结束：记进请求累计。接口没给 usage 的轮退回估算值，并把精确标记摘掉
    var tpsCloseRound = function () {
      var exact = tpsLiveExact();
      if (exact > 0) tps.authTokens += exact;
      else if (tps.liveTokens > 0) { tps.authTokens += tps.liveTokens; tps.authExact = false; }
      tps.genTime += tps.roundStart ? (performance.now() - tps.roundStart) / 1000 : 0;
      tps.roundStart = 0; tps.liveTokens = 0; tps.liveAuth = 0; tps.liveTrusted = false;
    };
    // 请求收尾：停计时器，把未经平滑的最终值发出去（「平均」要的是精确值），
    // 再通知空闲
    var tpsIdle = function (state) {
      if (tps.timer) { clearInterval(tps.timer); tps.timer = null; }
      var t = tpsTarget();
      if (t) DCP.emit('tps:update', eventMeta({ tps: t.tps, tokens: t.tokens, elapsed: t.elapsed, estimated: t.estimated, final: true }));
      DCP.emit('tps:idle', eventMeta({ state: state || 'stopped' }));
      DCP.emit('session:activity', eventMeta({ state: state || 'stopped' }));
    };

    // 先同步构造出站骨架并立刻返回合成 Response；会话恢复改为后台预检，
    // 不再让 IndexedDB 延迟官方加载态。
    var outbound = this.buildOutbound(body, init.headers || {}, { allowPendingAttachments: true });
    var thinkingEnabled = !!(outbound.body.thinking && outbound.body.thinking.type === 'enabled');
    self._firstUser = this.firstUserText(body.messages);
    var enc = new TextEncoder();
    var q = [], done = false, streamCtl = null, detached = false, consumerGone = false;
    var persistSse = null, onDetach = null, finalized = false;
    var persistDirty = false;
    var push = function (s) {
      if (finalized) return;
      if (requestActive && !requestIsCurrent()) {
        detached = true;
        if (onDetach) { try { onDetach(); } catch (e) {} }
      }
      if (persistSse) { try { persistSse(s); } catch (e) {} }
      if (consumerGone || detached) return;
      if (streamCtl) {
        try { streamCtl.enqueue(enc.encode(s)); return; } catch (e) {
          consumerGone = true;
          if (onDetach) { try { onDetach(); } catch (e) {} }
          return;
        }
      }
      q.push(s);
    };
    var finish = function () {
      done = true;
      if (!consumerGone && streamCtl) {
        try { streamCtl.close(); return; } catch (e) {}
      }
    };
    var ac = new AbortController();
    var requestIsCurrent = function () {
      return !search || typeof search.isRequestCurrent !== 'function' || search.isRequestCurrent(requestCtx);
    };
    var handleAbort = function () {
      // 当前会话点停止：立即取消上游。切会话造成的 abort/cancel 只脱离页面
      // reader，继续消费已经在途的请求，避免原对话被中途掐断。
      if (requestIsCurrent()) ac.abort();
      else {
        detached = true;
        if (onDetach) { try { onDetach(); } catch (e) {} }
      }
    };
    if (init.signal) {
      if (init.signal.aborted) handleAbort();
      else init.signal.addEventListener('abort', handleAbort, { once: true });
    }

    var stream = new ReadableStream({
      start: function (c) { streamCtl = c; },
      pull: function (c) {
        if (q.length) { c.enqueue(enc.encode(q.shift())); return; }
        if (done) { c.close(); return; }
      },
      cancel: function () {
        consumerGone = true;
        if (requestIsCurrent()) ac.abort();
        else {
          detached = true;
          if (onDetach) { try { onDetach(); } catch (e) {} }
        }
      }
    });

    // 页面把 error 事件标成不可继续的 error；而官网“继续生成”只认
    // stopped 或 done + max_tokens。已经有可见内容后断流，必须按官方的
    // “输出被截断”形状收尾，不能伪装成 end_turn，也不能只发 error。
    var hasVisibleContent = false, openBlocks = {};
    var closeOpenBlocks = function () {
      Object.keys(openBlocks).map(Number).sort(function (a, b) { return a - b; }).forEach(function (i) {
        push(self.sseEvent('content_block_stop', { type: 'content_block_stop', index: i }));
      });
      openBlocks = {};
    };
    var emitFailure = function (message, usage) {
      var text = String(message || '模型连接中断').slice(0, 200);
      if (!hasVisibleContent) {
        push(self.sseEvent('error', { type: 'error', error: { type: 'api_error', message: text } }));
        return false;
      }
      closeOpenBlocks();
      push(self.sseEvent('message_delta', { type: 'message_delta',
        delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: usage || {} }));
      push(self.sseEvent('message_stop', { type: 'message_stop' }));
      return true;
    };
    // 官方 demo 对“已有正文后断流”只展示 stopped/继续按钮，不会把上游
    // error 的 message 渲染出来。这里必须把真实原因透到界面，否则用户只看到
    // “已停止”却不知道是限流、超时还是网络断开。
    var notifyFailure = function (message, kept) {
      if (detached) return;
      var detail = String(message || '模型连接中断').slice(0, 300);
      var text = kept
        ? DCP.t('连接中断：{message}。已保留生成内容，可点击继续生成', { message: detail })
        : DCP.t('连接中断：{message}', { message: detail });
      Utils.toast(text, kept ? 6500 : 5500);
    };

    // 切会话后官方 React reader 可能已经卸载，继续转发也不会落盘。这里始终
    // 记录下游块的官方形状；只有确认进入 detached / reader 已取消后才写回
    // IndexedDB。所有写入通过 requestCtx.persistQueue 串行化，失败则保留
    // dirty 快照重试。
    var persistBlocks = [], persistMap = {}, persistStopReason = null, persistUsage = null;
    var persistStatus = 'pending', persistFinal = false, persistTimer = null;
    var cloneJson = function (v) { return JSON.parse(JSON.stringify(v)); };
    var shouldPersist = function () { return detached || consumerGone; };
    var retryPersist = function () {
      persistDirty = true;
      if (persistTimer) return;
      persistTimer = setTimeout(flushPersist, self.PERSIST_RETRY_MS);
    };
    var flushPersist = function () {
      persistTimer = null;
      if (!persistDirty || !shouldPersist() || !requestSessionId || !search ||
          typeof search.persistBridgeState !== 'function') return;
      persistDirty = false;
      var attempt = function () {
        var revision = ++requestCtx.persistRevision;
        var state = {
          blocks: cloneJson(persistBlocks),
          status: persistStatus,
          stopReason: persistStopReason,
          usage: persistUsage,
          assistantMessageId: requestCtx.assistantMessageId,
          bridgeMessageId: requestCtx.bridgeMessageId,
          revision: revision
        };
        var pending;
        try { pending = search.persistBridgeState(requestSessionId, state, requestCtx); }
        catch (e) { pending = Promise.reject(e); }
        Promise.resolve(pending).then(function (ok) {
          if (ok === false) retryPersist();
        }, retryPersist);
      };
      // 占位符可能晚于会话 ID 落盘。写前再按 sessionId 读一次，拿到精确
      // assistantMessageId 后才允许 persistBridgeState 更新。
      if (!requestCtx.assistantMessageId && typeof search.readSession === 'function') {
        Promise.resolve(search.readSession(requestSessionId)).then(function (s) {
          captureAssistant(s);
          attempt();
        }, attempt);
      } else {
        attempt();
      }
    };
    var schedulePersist = function (immediate) {
      if (!shouldPersist()) return;
      persistDirty = true;
      if (persistTimer) return;
      persistTimer = setTimeout(flushPersist, immediate ? 0 : 250);
    };
    onDetach = function () { schedulePersist(true); };
    persistSse = function (s) {
      var m = /^event: ([^\n]+)\ndata: ([\s\S]*)\n\n$/.exec(s);
      if (!m) return;
      var j;
      try { j = JSON.parse(m[2]); } catch (e) { return; }
      if (j.type === 'content_block_start') {
        var cb = j.content_block || {};
        var pb = null;
        if (cb.type === 'text') {
          pb = cloneJson(cb); pb.text = pb.text || ''; pb.citations = pb.citations || [];
        } else if (cb.type === 'thinking') {
          pb = cloneJson(cb); pb.thinking = pb.thinking || ''; pb.signature = pb.signature || '';
          pb.startedAt = pb.startedAt || Date.now(); pb.endedAt = pb.endedAt || null;
        } else if (['server_tool_use', 'web_search_tool_result', 'web_fetch_tool_result'].indexOf(cb.type) !== -1) {
          pb = cloneJson(cb);
        }
        if (pb) persistMap[j.index] = persistBlocks.push(pb) - 1;
      } else if (j.type === 'content_block_delta') {
        var d = j.delta || {}, pbi = persistMap[j.index], block = persistBlocks[pbi];
        if (block) {
          if (d.type === 'text_delta') block.text = String(block.text || '') + String(d.text || '');
          else if (d.type === 'thinking_delta') block.thinking = String(block.thinking || '') + String(d.thinking || '');
          else if (d.type === 'signature_delta') block.signature = String(block.signature || '') + String(d.signature || '');
        }
      } else if (j.type === 'content_block_stop') {
        var stopped = persistBlocks[persistMap[j.index]];
        if (stopped && stopped.type === 'thinking') stopped.endedAt = Date.now();
      } else if (j.type === 'message_delta') {
        persistStopReason = j.delta && j.delta.stop_reason || null;
        persistUsage = j.usage || persistUsage;
      } else if (j.type === 'message_stop') {
        persistFinal = true;
        persistStatus = 'done';
      }
      schedulePersist(j.type === 'message_stop');
    };
    var finalize = function (activityState, persistState, stopReason, abortUpstream) {
      if (finalized) return;
      finalized = true;
      if (persistState) {
        persistStatus = persistState;
        if (arguments.length >= 3) persistStopReason = stopReason;
        persistFinal = true;
        persistDirty = true;
        // 后台流一定自己落盘；用户停止/错误即使页面 reader 还在，也统一
        // 写一次终态，避免官网只把 UI 停在 stopped/error 而 IndexedDB 丢失。
        if (shouldPersist() || activityState === 'stopped' || activityState === 'error') {
          if (!requestSessionId) resolveOriginSession();
          schedulePersist(true);
        }
      }
      if (abortUpstream && ac) { try { ac.abort(); } catch (e) {} }
      tpsIdle(activityState);
      endRequest();
      finish();
    };
    var originResolving = false;
    var resolveOriginSession = async function () {
      if (originResolving || requestSessionId || !search ||
          typeof search.findSessionByRequestMessages !== 'function') return;
      if (!requestActive && !persistDirty) return;
      originResolving = true;
      try {
        var s = await Utils.withTimeout(
          search.findSessionByRequestMessages(body.messages, requestStartedAt),
          self.SESSION_REFRESH_TIMEOUT_MS,
          'origin session lookup timed out'
        );
        if (s && s.id && !requestSessionId) {
          requestSessionId = s.id;
          captureAssistant(s);
          if (requestActive) DCP.emit('session:activity', eventMeta({ state: 'generating' }));
          schedulePersist(true);
        }
      } catch (e) {
      } finally {
        originResolving = false;
      }
    };

    (async function () {
      var idx = 0;
      var nextIdx = function () { return idx++; };
      var usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      var addUsage = function (u) {
        var norm = self.normalizeUsage(u);
        if (!norm) return;
        self.USAGE_KEYS.forEach(function (k) {
          if (typeof norm[k] === 'number') usage[k] += norm[k];
        });
      };
      var wantTitle = !!(body.title && body.title.enabled);
      // 起名腿与主回答并行发起（标题只需首条用户消息，不必等回答完）——
      // 官方端点上标题由服务端在同一次请求里顺手生成，第三方端点没这个
      // 能力，用一条极小腿补上，延迟被主回答掩盖掉。来源由 demoTitleSource
      // 决定：deepseek=官方端点 title 参数腿；model=自定义模型提示词腿；
      // off=不起腿（收尾处退回首条消息截断）。
      // 注意：本闭包是无接收者调用的 async IIFE（bootstrap 还有 'use strict'），
      // 里面的 this 不是 DemoBridge（严格模式下为 undefined）——必须用函数顶部
      // 捕获的 self，否则 this.titleSource 直接 TypeError；且该段在下方 try 之前，
      // 异常会变成 unhandled rejection，表现为流既不推数据也不发请求、页面永远
      // 挂在"停止生成"（本次开发实测踩到）
      var titleSrc = self.titleSource();
      var titleLeg = null;
      if (wantTitle && titleSrc !== 'off') {
        // 走统一的 firstUserText：粘贴长文本转成 txt 附件后 content 是块数组，
        // 早前这里只认字符串，导致 firstUser0 恒为空、起名腿根本不发起
        var firstUser0 = self.firstUserText(body.messages);
        if (firstUser0) {
          titleLeg = (titleSrc === 'model'
            ? self.runTitleLegModel(firstUser0, outbound, ac.signal)
            : self.runTitleLeg(firstUser0, dsKey, ac.signal)
          ).catch(function () { return ''; });
        }
      }
      var roundSawDelta = false;
      var roundSawStart = false;
      try {
        if (ac.signal.aborted) throw self.abortError();
        push(self.sseEvent('message_start', {
          type: 'message_start',
          message: { id: requestCtx.bridgeMessageId, type: 'message', role: 'assistant',
            model: outbound.body.model, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
        }));
        DCP.emit('tps:start', eventMeta());
        DCP.emit('session:activity', eventMeta({ state: 'generating' }));
        resolveOriginSession();
        setTimeout(resolveOriginSession, 250);
        setTimeout(resolveOriginSession, 1000);

        // 会话/历史恢复不阻塞官方加载态；等待有上限，超时先照常请求。
        var requestSession = await waitRequestSession();
        if (requestSession && requestSession.id) requestSessionId = requestSession.id;
        captureAssistant(requestSession);
        if (ac.signal.aborted || (init.signal && init.signal.aborted)) {
          throw self.abortError();
        }
        if (requestSessionId) DCP.emit('session:activity', eventMeta({ state: 'generating' }));
        try {
          var canRecover = !search || typeof search.isRequestCurrent !== 'function' ||
            search.isRequestCurrent({ requestId: requestCtx.requestId, sessionId: requestSessionId });
          var recovered = canRecover && requestSession
            ? await search.recoverBridgeRequest(body.messages, requestSession)
            : null;
          if (recovered && recovered.messages) {
            body = Object.assign({}, body, { messages: recovered.messages });
            outbound = self.buildOutbound(body, init.headers || {}, { allowPendingAttachments: true });
            self._firstUser = self.firstUserText(body.messages);
            console.log('[DCP] recovered interrupted bridge history', {
              sessionId: recovered.sessionId,
              targetId: recovered.targetId,
              status: recovered.status,
              mode: recovered.mode,
              recoveredMessages: recovered.recoveredMessages,
              recoveredBlocks: recovered.recoveredBlocks
            });
          }
        } catch (e) {
          console.warn('[DCP] recover bridge history failed', e);
        }
        if (ac.signal.aborted || (init.signal && init.signal.aborted)) {
          throw self.abortError();
        }
        // 附件缓存就绪不阻塞首条 message_start，但必须阻塞第一次上游请求。
        // waitForFiles 自身不 reject；这里再用主 signal 保证用户停止可立即打断。
        var fileIds = self.outboundFileIds(body.messages);
        var demoApi = DCP.modules && DCP.modules.demoApi;
        if (fileIds.length && demoApi && typeof demoApi.waitForFiles === 'function') {
          try {
            await self.raceAbort(demoApi.waitForFiles(fileIds, self.FILE_WAIT_TIMEOUT_MS), ac.signal);
            outbound = self.buildOutbound(body, init.headers || {});
            self._firstUser = self.firstUserText(body.messages);
          } catch (waitError) {
            if (Utils.isAbortError(waitError)) throw waitError;
          }
        }
        // 工具循环：与原生行为一致——模型持续调用工具就持续供给结果，
        // 直到它自己停止调用（给出最终文本回答）。不设轮数上限、不加
        // 无进展检测之类的认为中断；需要停止时用页面自身的停止按钮
        // （abort 经 signal 传到在途请求，流关闭，demo 显示“已停止”）
        var messages = outbound.body.messages.slice();
        var stopReason = 'end_turn';
        var toolRoundIndex = 0;
        var refreshRequestSession = async function () {
          if (!search || typeof search.refreshRequestSession !== 'function' || !requestCtx) return;
          var before = requestSessionId;
          var s = await Utils.withTimeout(
            search.refreshRequestSession(requestCtx),
            self.SESSION_REFRESH_TIMEOUT_MS,
            'session refresh timed out'
          ).catch(function () { return null; });
          if (s && s.id) requestSessionId = s.id;
          captureAssistant(s);
          // 新对话首条消息的 ID 往往到工具轮后才落盘；补发一次带 ID 的生成中
          // 事件，侧栏与其它标签才能把转圈挂到正确的会话行。
          if (requestSessionId && requestSessionId !== before) {
            DCP.emit('session:activity', eventMeta({ state: 'generating' }));
          }
        };
        // 占用公式与原来完全一致；只是在每轮工具消息追加后也发射一次，
        // 让长任务过程中持续刷新，而不是等到整个工具循环结束才更新。
        // 工具轮后当前 messages 已经变化、但新请求的 usage 还没回来，因此这
        // 一次明确按请求结构估算；最终轮仍优先使用接口 usage 精确值。
        var emitCtxUsage = function (forceEstimate) {
          var uIn = (roundUsage && roundUsage.input_tokens) || 0;
          var uCacheRead = (roundUsage && roundUsage.cache_read_input_tokens) || 0;
          var uCacheCreate = (roundUsage && roundUsage.cache_creation_input_tokens) || 0;
          var exactUsed = uIn + uCacheRead + uCacheCreate;
          var estSys = Utils.estimateTokens(outbound.body.system || '');
          var estTool = Utils.estimateTokens(JSON.stringify(outbound.body.tools || []));
          var estMsg = Utils.estimateTokens(JSON.stringify(messages));
          var estTotal = estSys + estTool + estMsg;
          var exact = !forceEstimate && exactUsed > 0;
          var used = exact ? exactUsed : estTotal;
          var estimated = !exact;
          // 最终轮仍拿不到 input usage 时留一条诊断：端点到底回了什么形状的 usage
          // （控制台可见），便于判断是端点没回、还是协议字段不标准需要再补映射
          if (estimated && !forceEstimate) {
            console.log('[DCP] ctx usage: no input usage from endpoint, falling back to estimate', {
              round: toolRoundIndex, usage: roundUsage || null
            });
          }
          if (used > 0) {
            DCP.emit('ctx:api', eventMeta({
              used: used,
              input: exact ? uIn : 0,
              cacheRead: exact ? uCacheRead : 0,
              cacheCreate: exact ? uCacheCreate : 0,
              estSys: estSys, estTool: estTool, estMsg: estMsg, estimated: estimated,
              usageScope: exact ? 'current-request-usage' : 'current-messages-estimate',
              model: respModel || outbound.body.model || ''
            }));
          }
        };
        while (true) {
          var requestBody = Object.assign({}, outbound.body, { messages: messages });
          var payload = JSON.stringify(requestBody);
          var resp = await self.fetchWithDeadline(outbound.url, {
            method: 'POST', signal: ac.signal,
            headers: Object.assign({ 'Content-Type': 'application/json', 'Accept': 'text/event-stream' }, outbound.headers),
            body: payload
          }, self.MAIN_HEADERS_TIMEOUT_MS);
          if (!resp.ok) {
            var et = await resp.text().catch(function () { return ''; });
            var em = et; try { var ej = JSON.parse(et); em = (ej.error && ej.error.message) || et; } catch (e) {}
            console.warn('[DCP] endpoint rejected request', {
              status: resp.status,
              messageCount: messages.length,
              payloadBytes: payload.length,
              roles: messages.map(function (m) { return m && m.role; }),
              blockTypes: messages.reduce(function (acc, m) {
                (Array.isArray(m && m.content) ? m.content : []).forEach(function (b) { if (b && b.type) acc[b.type] = (acc[b.type] || 0) + 1; });
                return acc;
              }, {})
            });
            emitFailure('模型端点错误 ' + resp.status + '：' + String(em).slice(0, 200), usage);
            notifyFailure('模型端点错误 ' + resp.status + '：' + String(em).slice(0, 300), false);
            finalize('error', hasVisibleContent ? 'done' : 'error', hasVisibleContent ? 'max_tokens' : null, true);
            return;
          }
          var blocks = [];       // 本轮完整块（供下一轮历史）
          var partial = {};      // index → 累积 input_json
          var roundUsage = null, roundStop = 'end_turn', respModel = '';
          // 速率计时器按请求走（见 intercept 开头 tps 注释）：首轮起一次，收尾 tpsIdle() 清
          if (!tps.timer) tps.timer = setInterval(function () { tpsEmit(); }, 250);
          // usage 合并：Anthropic 系把 input 类放在 message_start.message.usage、
          // output 放在 message_delta.usage，很多第三方端点只给其中一个——
          // 以前只读 message_delta，遇到「只在 message_start 给 input_tokens」
          // 的端点就算出 used=0，圆圈永远显示 0%。这里按字段合并，0 不覆盖已有值。
          // 另外任何事件上挂的 usage 都收（StepFun 在 delta 上带累计
          // output_tokens；个别端点到 message_stop 才给 usage），OpenAI 风格
          // 字段由 normalizeUsage 换算
          var mergeUsage = function (u) { roundUsage = self.mergeUsage(roundUsage, u); };
          roundSawDelta = false;
          // 本轮是否已收到 message_start：异常收口时只有它到了才有精确 input usage 可发
          roundSawStart = false;
          await self.pump(resp.body, function (j) {
            if (j.type === 'message_start' && j.message && j.message.model) respModel = j.message.model;
            if (j.type === 'message_start') {
              roundSawStart = true;
              tps.roundStart = performance.now();
              tps.liveTokens = 0; tps.liveAuth = 0; tps.liveTrusted = false;
            }
            if (j.type === 'message_start' && j.message) mergeUsage(j.message.usage);
            if (j.usage) mergeUsage(j.usage);
            // 实时 token 数：端点在 delta 上带了累计 usage.output_tokens 就直接用。
            // message_start 里那个 0/1 是 Anthropic 协议的占位值，不算；逐 delta
            // 的值要亲眼见过它递增一次才采信（防某个端点每个 delta 都回同一个
            // 占位数）；message_delta 回的按协议就是这一轮的完整输出量
            if (j.type !== 'message_start' && j.usage) {
              var uNorm = self.normalizeUsage(j.usage);
              var uOut = uNorm ? (Number(uNorm.output_tokens) || 0) : 0;
              if (uOut > 0) {
                if (j.type === 'message_delta' || (uOut > tps.liveAuth && tps.liveAuth > 0)) tps.liveTrusted = true;
                if (uOut > tps.liveAuth) tps.liveAuth = uOut;
              }
            }
            if (j.type === 'content_block_start') {
              var cb = j.content_block || {};
              var b = { type: cb.type, raw: cb, index: nextIdx() };
              blocks.push(b); partial[b.index] = '';
              if (cb.type === 'text' || cb.type === 'thinking' || cb.type === 'tool_use') {
                // 某些第三方端点会忽略 thinking:disabled，仍返回 thinking 块。
                // 官方开关关闭时不向下游转发，避免界面出现推理文本。
                var forwardBlock = cb.type !== 'thinking' || thinkingEnabled;
                if (forwardBlock) openBlocks[b.index] = true;
                if (cb.type === 'text' && cb.text) hasVisibleContent = true;
                if (forwardBlock) push(self.sseEvent('content_block_start', { type: 'content_block_start', index: b.index, content_block: cb }));
              }
            } else if (j.type === 'content_block_delta') {
              var d = j.delta || {};
              var blk = blocks[blocks.length - 1];
              if (!blk) return;
              // 工具入参的 JSON 也是模型逐字吐出来的输出，要计入 token。以前不计，
              // 纯工具轮的实时值只有真实值的一个零头（实测估 10、接口回 113）
              if (d.type === 'input_json_delta') {
                var pj = d.partial_json || '';
                partial[blk.index] += pj;
                tps.liveTokens += Utils.estimateTokens(pj);
                return;
              }
              if (d.type === 'text_delta' || d.type === 'thinking_delta' || d.type === 'signature_delta') {
                if (blk.type === 'tool_use') return;
                if (blk.type === 'thinking' && !thinkingEnabled) return;
                if (d.type === 'text_delta') {
                  tps.liveTokens += Utils.estimateTokens(d.text || '');
                  if (d.text) hasVisibleContent = true;
                } else if (d.type === 'thinking_delta') tps.liveTokens += Utils.estimateTokens(d.thinking || '');
                push(self.sseEvent('content_block_delta', { type: 'content_block_delta', index: blk.index, delta: d }));
              }
            } else if (j.type === 'content_block_stop') {
              var b2 = blocks[blocks.length - 1];
              if (b2) {
                delete openBlocks[b2.index];
                if (b2.type === 'tool_use') {
                  try { b2.raw.input = JSON.parse(partial[b2.index] || '{}'); } catch (e) { b2.raw.input = {}; }
                }
                if (b2.type !== 'thinking' || thinkingEnabled) {
                  push(self.sseEvent('content_block_stop', { type: 'content_block_stop', index: b2.index }));
                }
              }
            } else if (j.type === 'message_delta') {
              var delta = j.delta || {};
              var rawStop = delta.stop_reason != null ? delta.stop_reason : delta.finish_reason;
              var normalizedStop = self.normalizeStopReason(rawStop);
              if (normalizedStop) {
                roundSawDelta = true;
                roundStop = normalizedStop;
              } else if (rawStop != null && rawStop !== '') {
                // 非空但无法识别才是真协议错误；null/缺省多为兼容层的中间 usage 更新
                throw new Error('模型响应缺少有效的 stop_reason');
              }
              // usage 已在回调顶部统一合并（任何事件上的 j.usage）
              tpsEmit();
            } else if (j.type === 'message_stop') {
              // 少数兼容层只发 message_stop、不发最终 message_delta。流已经干净
              // 结束就按 end_turn 收口；真正半途 EOF（没有 message_stop）仍在下面报错
              if (!roundSawDelta) {
                roundSawDelta = true;
                roundStop = 'end_turn';
              }
            }
          }, ac.signal);
          if (!roundSawDelta) throw new Error('模型响应在完成前中断');
          // 本轮结束：记进请求累计并立刻发一次。此时多半已拿到接口 usage 的精确
          // output_tokens；没有则退回估算值并保留 estimated:true，界面不会误标成
          // 接口精确值
          tpsCloseRound();
          tpsEmit(true);
          addUsage(roundUsage);
          var toolUses = blocks.filter(function (b) { return b.type === 'tool_use'; });
          if (roundStop !== 'tool_use' || !toolUses.length) { stopReason = roundStop; break; }
          // 有工具调用 → 逐个跑 DeepSeek 原生腿
          var results = [];
          for (var ti = 0; ti < toolUses.length; ti++) {
            var tu = toolUses[ti];
            var leg;
            try {
              leg = await self.runLeg(tu.raw.name, tu.raw.input || {}, dsKey, push, nextIdx, ac.signal, tu.raw.id, toolRoundIndex);
              addUsage(leg.usage);
            } catch (le) {
              // 用户停止不是“搜索失败”：AbortError（或主 signal 已中止）必须
              // 立即抛回统一 finalize，不能合成 search_unavailable 块。
              if (Utils.isAbortError(le) || ac.signal.aborted) throw le;
              // 腿失败 → 原生失败形状的搜索块 + 空结果喂回。id 必须配对：
              // 旧版结果固定用 srvtoolu_b_x，而调用块是随机 id，官方会话会
              // 出现连续 user(tool_result)，下一次请求直接变成非法消息序列。
              var fidx = nextIdx();
              var failId = 'srvtoolu_b_' + Math.random().toString(36).slice(2, 8);
              var failKind = toolRoundIndex > 0 ? 'deep_search' : 'search';
              push(self.sseEvent('content_block_start', { type: 'content_block_start', index: fidx,
                content_block: { type: 'server_tool_use', id: failId, name: 'deepseek_web_search', input: { action: 'search', queries: [String((tu.raw.input || {}).query || '').slice(0, 80)] }, kind: failKind } }));
              push(self.sseEvent('content_block_stop', { type: 'content_block_stop', index: fidx }));
              var ridx = nextIdx();
              push(self.sseEvent('content_block_start', { type: 'content_block_start', index: ridx,
                content_block: { type: 'web_search_tool_result', tool_use_id: failId, kind: failKind, content: [{ type: 'web_search_tool_result_error', error_code: 'search_unavailable' }] } }));
              push(self.sseEvent('content_block_stop', { type: 'content_block_stop', index: ridx }));
              leg = { text: '（搜索失败：' + String(le && le.message || le).slice(0, 120) + '）' };
            }
            results.push({ type: 'tool_result', tool_use_id: tu.raw.id, content: String(leg.text || '') || '（无结果）' });
          }
          // 历史追加：assistant 原样 + user tool_result（tool_result 在前，无文本）
          messages = messages.concat([
            { role: 'assistant', content: blocks.map(function (b) { return b.raw; }) },
            { role: 'user', content: results }
          ]);
          toolRoundIndex++;
          await refreshRequestSession();
          emitCtxUsage(true);
        }
        // 最终轮再更新一次；公式与上面每轮工具消息追加后相同，但这一轮
        // 已有本请求 usage，优先标记为精确值。
        await refreshRequestSession();
        emitCtxUsage(false);
        // 收尾
        var sr = (stopReason === 'end_turn' || stopReason === 'max_tokens' || stopReason === 'refusal') ? stopReason : 'end_turn';
        var delta = { stop_reason: sr, stop_sequence: null };
        if (wantTitle) {
          // 优先起名腿拿到的标题（deepseek 源是服务端生成的官方同款；model
          // 源是自定义模型输出、已过 cleanTitle 清洗）；腿关闭/失败时退回首条
          // 消息截断——桥接此前行为
          var title = '';
          if (titleLeg) { try { title = (await titleLeg) || ''; } catch (e) { title = ''; } }
          if (!title) {
            // 同样走 firstUserText：早前这里只认字符串，粘贴 txt 之后连兜底
            // 截断都取不到东西，标题直接是空的
            var fb = self.firstUserText(messages);
            if (fb) title = fb.replace(/\s+/g, ' ').trim().slice(0, 20);
          }
          if (title) delta.title = title;
        }
        closeOpenBlocks();
        push(self.sseEvent('message_delta', { type: 'message_delta', delta: delta, usage: usage }));
        push(self.sseEvent('message_stop', { type: 'message_stop' }));
        finalize('done', 'done', sr, false);
      } catch (e) {
        // 用户停止 / 断流 / 端点报错：正常收尾那次的 emitCtxUsage(false) 不会
        // 执行，环会停在上一工具轮留下的「估算」快照（2026-12-01 实测）。本轮
        // message_start 已给出精确 input usage 时照样按精确值收口——当前上下文
        // 就是本次请求的输入，与正常收尾同一口径。只有本轮真正开始过才发：
        // 连接在 message_start 之前就断时 roundUsage 为空，没有精确值可发
        var flushCtx = function () {
          if (!roundSawStart || typeof emitCtxUsage !== 'function' || !roundUsage) return;
          var exact = (Number(roundUsage.input_tokens) || 0) +
            (Number(roundUsage.cache_read_input_tokens) || 0) +
            (Number(roundUsage.cache_creation_input_tokens) || 0);
          if (exact > 0) {
            try { emitCtxUsage(false); } catch (ce) { console.warn('[DCP] flush ctx usage failed', ce); }
          }
        };
        if (Utils.isAbortError(e)) {
          flushCtx();
          finalize('stopped', 'stopped', null, true);
          return;
        }
        var detail = String(e && e.message || e).slice(0, 300);
        var kept = emitFailure(detail, usage);
        notifyFailure(detail, kept);
        if (kept) {
          console.warn('[DCP] stream interrupted; marked partial answer as max_tokens for continuation', e);
        }
        flushCtx();
        finalize('error', kept ? 'done' : 'error', kept ? 'max_tokens' : null, true);
      }
    })().catch(function (e) {
      // title leg 初始化、ReadableStream 构造等主 try 之前的异常也必须收口，
      // 否则页面会一直停在“停止生成”，既看不到 error 也不关流。
      if (Utils.isAbortError(e)) {
        finalize('stopped', 'stopped', null, true);
        return;
      }
      var detail = String(e && e.message || e).slice(0, 300);
      push(self.sseEvent('error', { type: 'error', error: { type: 'api_error', message: detail } }));
      notifyFailure(detail, false);
      finalize('error', 'error', null, true);
    });

    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' } });
  }
};
DCP.modules.demoBridge = DemoBridge;
