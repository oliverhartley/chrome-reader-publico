(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.ChromeReaderJxaHelpers = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var MAX_FILE_BYTES = 25 * 1024 * 1024;
  var SUPPORTED_EXTENSIONS = ['.pdf', '.txt', '.md', '.markdown', '.html', '.htm', '.xhtml'];
  var BROWSER_CAPTURE_DELIMITER = '<<<CR_FIELD_SEP_7A9F>>>';

  function validateHttpUrl(rawUrl) {
    if (typeof rawUrl !== 'string') {
      return { ok: false, error: 'URL must be a string.' };
    }
    var trimmed = rawUrl.trim();
    if (!trimmed) {
      return { ok: false, error: 'URL cannot be empty.' };
    }
    if (/[\r\n\0]/.test(trimmed)) {
      return { ok: false, error: 'URL contains invalid control characters.' };
    }
    if (!/^https?:\/\/\S+$/i.test(trimmed)) {
      return { ok: false, error: 'Only http:// and https:// URLs are supported.' };
    }
    return { ok: true, url: trimmed };
  }

  function parseCurlHeaders(rawHeadersText) {
    if (typeof rawHeadersText !== 'string' || !rawHeadersText.trim()) {
      return { status: 0, contentType: '' };
    }
    var blocks = rawHeadersText.replace(/\r\n/g, '\n').trim().split(/\n\n+/);
    var lastBlock = blocks[blocks.length - 1] || '';
    var lines = lastBlock.split('\n');
    var status = 0;
    var contentType = '';

    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i];
      if (i === 0) {
        var statusMatch = line.match(/^HTTP\/\S+\s+(\d{3})/i);
        if (statusMatch) {
          status = Number.parseInt(statusMatch[1], 10) || 0;
        }
        continue;
      }
      var colonIdx = line.indexOf(':');
      if (colonIdx !== -1) {
        var key = line.slice(0, colonIdx).trim().toLowerCase();
        var val = line.slice(colonIdx + 1).trim();
        if (key === 'content-type') {
          contentType = val;
        }
      }
    }

    return { status: status, contentType: contentType };
  }

  function parseCurlWriteOut(writeOutText, fallbackUrl) {
    var status = 0;
    var url = fallbackUrl || '';
    var contentType = '';
    if (typeof writeOutText === 'string') {
      var lines = writeOutText.replace(/\r\n/g, '\n').split('\n');
      for (var i = lines.length - 1; i >= 0; i -= 1) {
        var line = lines[i];
        if (line.indexOf('__CR_CURL_META__\t') === 0) {
          var parts = line.split('\t');
          status = Number.parseInt(parts[1] || '0', 10) || 0;
          if (parts[2]) url = parts[2];
          if (parts[3]) contentType = parts[3];
          break;
        }
      }
    }
    return { status: status, url: url, contentType: contentType };
  }

  function isBinaryContentType(contentType, url) {
    var ct = String(contentType || '').toLowerCase();
    var lowerUrl = String(url || '').toLowerCase();
    if (
      ct.indexOf('application/pdf') !== -1 ||
      ct.indexOf('application/octet-stream') !== -1 ||
      ct.indexOf('image/') === 0 ||
      ct.indexOf('audio/') === 0 ||
      ct.indexOf('video/') === 0
    ) {
      return true;
    }
    if (/\.pdf(?:[?#]|$)/i.test(lowerUrl)) {
      return true;
    }
    return false;
  }

  function mapRateToAVSpeech(rate, minRate, defaultRate, maxRate) {
    var min = typeof minRate === 'number' && Number.isFinite(minRate) ? minRate : 0.0;
    var def = typeof defaultRate === 'number' && Number.isFinite(defaultRate) ? defaultRate : 0.5;
    var max = typeof maxRate === 'number' && Number.isFinite(maxRate) ? maxRate : 1.0;

    var r = typeof rate === 'number' && Number.isFinite(rate) ? rate : 1.0;
    if (r < 0.5) r = 0.5;
    if (r > 2.5) r = 2.5;

    var mapped;
    if (r <= 1.0) {
      mapped = def * (0.4 + 0.6 * r);
    } else {
      mapped = def + Math.min(0.45, (r - 1.0) * 0.16);
    }

    if (mapped < min) mapped = min;
    if (mapped > max) mapped = max;
    return Number(mapped.toFixed(4));
  }

  function mapPitchToAVSpeech(pitch) {
    var p = typeof pitch === 'number' && Number.isFinite(pitch) ? pitch : 1.0;
    if (p < 0.5) p = 0.5;
    if (p > 2.0) p = 2.0;
    return Number(p.toFixed(3));
  }

  function isSupportedDocumentPath(filePath) {
    if (typeof filePath !== 'string') {
      return false;
    }
    var lower = filePath.trim().toLowerCase();
    for (var i = 0; i < SUPPORTED_EXTENSIONS.length; i += 1) {
      var ext = SUPPORTED_EXTENSIONS[i];
      if (lower.slice(-ext.length) === ext) {
        return true;
      }
    }
    return false;
  }

  function isBinaryDocumentPath(filePath) {
    if (typeof filePath !== 'string') {
      return false;
    }
    return filePath.trim().toLowerCase().slice(-4) === '.pdf';
  }

  function inferMimeType(filePath) {
    var lower = String(filePath || '').trim().toLowerCase();
    if (lower.slice(-4) === '.pdf') return 'application/pdf';
    if (lower.slice(-3) === '.md' || lower.slice(-9) === '.markdown') return 'text/markdown';
    if (lower.slice(-5) === '.html' || lower.slice(-4) === '.htm' || lower.slice(-6) === '.xhtml') {
      return 'text/html';
    }
    return 'text/plain';
  }

  function mergeStorageRecords(existingObj, items) {
    var out = {};
    if (existingObj && typeof existingObj === 'object' && !Array.isArray(existingObj)) {
      var keys = Object.keys(existingObj);
      for (var i = 0; i < keys.length; i += 1) {
        out[keys[i]] = existingObj[keys[i]];
      }
    }
    if (items && typeof items === 'object' && !Array.isArray(items)) {
      var itemKeys = Object.keys(items);
      for (var j = 0; j < itemKeys.length; j += 1) {
        out[itemKeys[j]] = items[itemKeys[j]];
      }
    }
    return out;
  }

  function pickStorageRecords(storeObj, keys) {
    var base =
      storeObj && typeof storeObj === 'object' && !Array.isArray(storeObj)
        ? storeObj
        : {};
    if (keys === undefined || keys === null) {
      return mergeStorageRecords(base, null);
    }
    var targetKeys = Array.isArray(keys) ? keys : [keys];
    var out = {};
    for (var i = 0; i < targetKeys.length; i += 1) {
      var k = targetKeys[i];
      if (typeof k === 'string' && Object.prototype.hasOwnProperty.call(base, k)) {
        out[k] = base[k];
      }
    }
    return out;
  }

  function parseBrowserCaptureOutput(rawText, browserName) {
    if (typeof rawText !== 'string' || !rawText.trim()) {
      return {
        browser: browserName || '',
        url: '',
        title: '',
        error: 'Browser did not return active tab metadata.',
      };
    }
    var parts = rawText.split(BROWSER_CAPTURE_DELIMITER);
    var url = (parts[0] || '').trim();
    var title = (parts[1] || '').trim();
    var selectionText = (parts[2] || '').trim();
    var html = (parts[3] || '').trim();

    if (!url && !selectionText && !html) {
      return {
        browser: browserName || '',
        url: '',
        title: title,
        error: 'No active tab found in ' + (browserName || 'browser') + '.',
      };
    }

    var res = {
      browser: browserName || '',
      url: url,
      title: title,
    };
    if (selectionText) res.selectionText = selectionText;
    if (html) res.html = html;
    return res;
  }

  function parseBridgeRequestBody(rawBody) {
    if (typeof rawBody === 'string') {
      return JSON.parse(rawBody);
    }
    return rawBody;
  }

  function buildEvaluateBridgeReceiveScript(envelope) {
    return (
      'window.__crBridgeReceive && window.__crBridgeReceive(' +
      JSON.stringify(envelope) +
      ');'
    );
  }

  function buildEvaluateBridgeEventScript(event) {
    return (
      'window.__crBridgeEvent && window.__crBridgeEvent(' +
      JSON.stringify(event) +
      ');'
    );
  }

  return {
    MAX_FILE_BYTES: MAX_FILE_BYTES,
    SUPPORTED_EXTENSIONS: SUPPORTED_EXTENSIONS,
    BROWSER_CAPTURE_DELIMITER: BROWSER_CAPTURE_DELIMITER,
    validateHttpUrl: validateHttpUrl,
    parseCurlHeaders: parseCurlHeaders,
    parseCurlWriteOut: parseCurlWriteOut,
    isBinaryContentType: isBinaryContentType,
    mapRateToAVSpeech: mapRateToAVSpeech,
    mapPitchToAVSpeech: mapPitchToAVSpeech,
    isSupportedDocumentPath: isSupportedDocumentPath,
    isBinaryDocumentPath: isBinaryDocumentPath,
    inferMimeType: inferMimeType,
    mergeStorageRecords: mergeStorageRecords,
    pickStorageRecords: pickStorageRecords,
    parseBrowserCaptureOutput: parseBrowserCaptureOutput,
    parseBridgeRequestBody: parseBridgeRequestBody,
    buildEvaluateBridgeReceiveScript: buildEvaluateBridgeReceiveScript,
    buildEvaluateBridgeEventScript: buildEvaluateBridgeEventScript,
  };
});
