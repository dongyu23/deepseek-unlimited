/* ============================================================
 * modules/officialdocument：PDF 的官方解析适配
 *
 * 官方端点：官网已经把 PDF 以 rich_layout_recognition 上传到 Files API，
 *           对话里继续引用 file_id，本模块不介入。
 * 第三方端点：第三方不认 DeepSeek file_id，调用官方 OCR /v1/tools/ocr，
 *           同样使用 rich_layout_recognition，把逐页文本内联进请求。
 *
 * 只复用官网已经选中的 File/Blob，不新增上传按钮或自定义文件卡片。
 * ============================================================ */
var OfficialDocument = {
  OCR_URL: 'https://api.deepseek.com/v1/tools/ocr',
  OCR_TIMEOUT_MS: 180000,
  MAX_FILE_BYTES: 100 * 1024 * 1024,
  MAX_TEXT_BYTES: 8 * 1024 * 1024,
  PURPOSE: 'rich_layout_recognition',

  isPdf: function (value) {
    if (!value) return false;
    if (typeof value === 'string') return /\.pdf$/i.test(value) || /^application\/pdf\b/i.test(value);
    var name = value.name || value.filename || '';
    var type = value.type || value.mime_type || value.mimeType || '';
    return /\.pdf$/i.test(name) || /^application\/pdf\b/i.test(type);
  },

  asFile: function (blob, filename) {
    if (!blob) return null;
    if (typeof File !== 'undefined' && blob instanceof File) return blob;
    if (typeof File === 'function') {
      try { return new File([blob], filename || 'document.pdf', { type: blob.type || 'application/pdf' }); }
      catch (e) {}
    }
    return blob;
  },

  errorText: function (body, fallback) {
    if (!body) return fallback;
    if (typeof body === 'string') return body.slice(0, 300);
    if (body.error && body.error.message) return String(body.error.message).slice(0, 300);
    if (body.message) return String(body.message).slice(0, 300);
    return fallback;
  },

  formatResult: function (result, filename) {
    if (!result || !Array.isArray(result.pages) || !result.pages.length) {
      throw new Error(DCP.t('PDF 解析结果为空'));
    }
    var parts = [];
    var truncated = false;
    result.pages.forEach(function (page, index) {
      var text = String(page && page.text || '').trim();
      var pageNo = (page && page.index != null ? page.index : index) + 1;
      // 空页也保留占位，避免头部写“共 N 页”但正文实际少几页
      parts.push('--- ' + DCP.t('第 {n} 页', { n: pageNo }) + ' ---\n' + (text || DCP.t('（本页未识别到文字）')));
      if (page && page.finish_reason === 'length') truncated = true;
    });
    if (!parts.length) throw new Error(DCP.t('PDF 解析结果为空'));
    var text = DCP.t('【PDF 文档：{name}，共 {n} 页】', { name: filename || 'document.pdf', n: result.page_count || result.pages.length }) +
      '\n\n' + parts.join('\n\n');
    if (truncated) text += '\n\n' + DCP.t('（部分页面输出达到上限，文本可能不完整）');
    return { text: text, truncated: truncated };
  },

  parsePdf: function (blob, apiKey, options) {
    options = options || {};
    var self = this;
    if (!blob) return Promise.reject(new Error(DCP.t('PDF 原始文件不可用')));
    if (!apiKey) return Promise.reject(new Error(DCP.t('PDF 解析需要官方 DeepSeek API Key')));
    if (Number(blob.size) > self.MAX_FILE_BYTES) {
      return Promise.reject(new Error(DCP.t('PDF 文件超过 100 MiB')));
    }
    var file = self.asFile(blob, options.filename);
    var form = new FormData();
    // 官方要求 purpose 必须排在 file 之前
    form.append('purpose', self.PURPOSE);
    form.append('file', file, options.filename || file.name || 'document.pdf');
    var fetchImpl = options.fetchImpl || (DCP.modules.demoApi && DCP.modules.demoApi._origFetch) || window.fetch;
    if (typeof fetchImpl !== 'function') return Promise.reject(new Error('fetch unavailable'));
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, options.timeoutMs || self.OCR_TIMEOUT_MS) : null;
    var operation = Promise.resolve().then(function () {
      return fetchImpl(self.OCR_URL, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + apiKey },
        body: form,
        signal: controller ? controller.signal : undefined
      });
    }).then(function (resp) {
      return resp.text().then(function (raw) {
        var body = null;
        try { body = JSON.parse(raw); } catch (e) {}
        if (!resp.ok) {
          throw new Error(DCP.t('PDF 解析失败：{message}', { message: self.errorText(body, 'HTTP ' + resp.status) }));
        }
        if (!body || body.error) {
          throw new Error(DCP.t('PDF 解析失败：{message}', { message: self.errorText(body, 'empty response') }));
        }
        return body;
      });
    }).then(function (result) {
      var formatted = self.formatResult(result, options.filename || file.name);
      if (typeof Blob !== 'undefined' && new Blob([formatted.text]).size > self.MAX_TEXT_BYTES) {
        throw new Error(DCP.t('PDF 解析结果超过 8 MiB'));
      }
      return {
        id: result.id || '',
        purpose: result.purpose || self.PURPOSE,
        pageCount: result.page_count || result.pages.length,
        text: formatted.text,
        truncated: formatted.truncated,
        usage: result.usage || null
      };
    });
    return operation.finally(function () {
      if (timer) clearTimeout(timer);
    }).catch(function (error) {
      if (controller && controller.signal.aborted) throw new Error(DCP.t('PDF 解析超时'));
      throw error;
    });
  },

  ensureText: function (rec, apiKey, options) {
    options = options || {};
    if (!rec) return Promise.reject(new Error(DCP.t('PDF 原始文件不可用')));
    if (typeof rec.text === 'string' && rec.text) return Promise.resolve(rec);
    if (rec._pdfParsePromise) return rec._pdfParsePromise;
    // 同一附件解析失败后不在每次发送时反复调用付费 OCR；移除并重新添加附件
    // 会创建新 record，从而可以显式重试
    if (rec.ocrError && !options.retry) return Promise.reject(new Error(rec.ocrError));
    var self = this;
    var api = DCP.modules && DCP.modules.demoApi;
    var blob = rec.file || rec.blob || null;
    if (!blob && rec.dataUrl && api && typeof api._dataUrlToBlob === 'function') {
      try { blob = api._dataUrlToBlob(rec.dataUrl); } catch (e) {}
    }
    if (!blob) return Promise.reject(new Error(DCP.t('PDF 原始文件不可用，请移除后重新添加')));
    rec._pdfParsePromise = self.parsePdf(blob, apiKey, {
      filename: rec.name || options.filename,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs
    }).then(function (parsed) {
      rec.text = parsed.text;
      rec.truncated = parsed.truncated;
      rec.error = null;
      rec.ocrError = null;
      rec.parsedBy = 'deepseek-ocr';
      rec.ocrPurpose = parsed.purpose;
      rec.ocrPageCount = parsed.pageCount;
      rec.ocrUsage = parsed.usage;
      rec.weightBytes = Math.min(new Blob([rec.text]).size, self.MAX_TEXT_BYTES);
      if (api && typeof api._persistFileRecord === 'function') api._persistFileRecord(rec);
      return rec;
    }, function (error) {
      rec.error = 'pdf_parse_failed';
      rec.ocrError = String(error && error.message || error);
      if (api && typeof api._persistFileRecord === 'function') api._persistFileRecord(rec);
      throw error;
    }).finally(function () {
      rec._pdfParsePromise = null;
    });
    return rec._pdfParsePromise;
  }
};
DCP.modules.officialDocument = OfficialDocument;
