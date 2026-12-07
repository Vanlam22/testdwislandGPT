/**
 * 發票辨識準確度測試（Google Apps Script + Gemini）
 *
 * 使用方式請看同資料夾的 README.md。
 * 這個程式要「綁定」在一份 Google Sheet 上（擴充功能 → Apps Script）。
 */

// ===== 基本設定 =====

var SHEET_RESULT = '辨識結果';
var SHEET_STATS = '正確率統計';

var DEFAULT_MODEL = 'gemini-flash-latest';
var DEFAULT_FALLBACK_MODELS = 'gemini-flash-lite-latest'; // 主要模型忙碌時改用（逗號分隔，可設多個）
var DEFAULT_INTERVAL_MS = 5000;        // 每張之間等待的時間（免費額度有每分鐘次數限制）
var MAX_RUNTIME_MS = 5 * 60 * 1000;    // Apps Script 單次最多跑 6 分鐘，留 1 分鐘緩衝
var MAX_FILE_BYTES = 14 * 1024 * 1024; // 超過這個大小的檔案不送出（Gemini 單次請求上限約 20MB）

var SUPPORTED_MIME = {
  'image/jpeg': true,
  'image/png': true,
  'image/webp': true,
  'image/heic': true,
  'image/heif': true,
  'application/pdf': true
};

// 欄位順序（改這裡要連同 writeRow_ 一起改）
var HEADERS = [
  '處理時間', '檔名', '單據類型', '發票號碼', '開立日期',
  '賣方統編', '賣方名稱', '買方統編', '未稅金額', '稅額', '總額', '品項',
  'AI信心', 'AI備註', '自動檢核', '重複檢查', '狀態',
  '已核對', '錯誤欄位', '核對備註',
  '檔案ID', '圖片指紋'
];
var COL = {};
HEADERS.forEach(function (h, i) { COL[h] = i + 1; });

// 可以在「錯誤欄位」填的欄位名稱
var CHECK_FIELDS = [
  '單據類型', '發票號碼', '開立日期', '賣方統編', '賣方名稱',
  '買方統編', '未稅金額', '稅額', '總額', '品項'
];

var DOC_TYPES = [
  '三聯式發票', '二聯式發票', '電子發票證明聯', '收銀機發票',
  '收據', '交通票證', '其他'
];

// ===== 選單 =====

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('🧾 發票辨識')
    .addItem('⚙️ 初始設定', 'setupWizard')
    .addSeparator()
    .addItem('▶️ 辨識資料夾中的新檔案', 'processNewFiles')
    .addItem('🔁 重新辨識失敗的列', 'reprocessFailedRows')
    .addItem('🔁 重新辨識選取的列', 'reprocessSelectedRows')
    .addItem('🔍 重新檢查重複', 'refreshDuplicates')
    .addSeparator()
    .addItem('📊 計算正確率', 'computeAccuracy')
    .addToUi();
}

// ===== 初始設定 =====

function setupWizard() {
  var ui = SpreadsheetApp.getUi();
  var props = PropertiesService.getScriptProperties();

  var r1 = ui.prompt('步驟 1/3：Gemini API 金鑰',
    '請貼上在 Google AI Studio 申請的 API 金鑰。\n' +
    '（金鑰只會存在這個程式的設定裡，不會出現在試算表上。已經設定過、不想更改的話請直接按「取消」。）',
    ui.ButtonSet.OK_CANCEL);
  if (r1.getSelectedButton() === ui.Button.OK && r1.getResponseText().trim()) {
    props.setProperty('GEMINI_API_KEY', r1.getResponseText().trim());
  }

  var r2 = ui.prompt('步驟 2/3：發票照片資料夾',
    '請貼上存放發票照片的 Google 雲端硬碟資料夾網址。\n' +
    '（例如 https://drive.google.com/drive/folders/xxxxxxxx）',
    ui.ButtonSet.OK_CANCEL);
  if (r2.getSelectedButton() === ui.Button.OK && r2.getResponseText().trim()) {
    var folderId = extractFolderId_(r2.getResponseText().trim());
    if (!folderId) {
      ui.alert('看不懂這個資料夾網址，請重新執行「初始設定」。');
      return;
    }
    try {
      DriveApp.getFolderById(folderId).getName();
    } catch (e) {
      ui.alert('打不開這個資料夾，請確認網址正確、而且你有權限。\n\n' + e.message);
      return;
    }
    props.setProperty('SOURCE_FOLDER_ID', folderId);
  }

  var r3 = ui.prompt('步驟 3/3：公司統一編號（選填）',
    '填了之後，三聯式發票會自動檢查「買方統編」是不是公司的。\n不需要的話請按「取消」。',
    ui.ButtonSet.OK_CANCEL);
  if (r3.getSelectedButton() === ui.Button.OK) {
    var tid = r3.getResponseText().replace(/\D/g, '');
    if (tid && !isValidTaxId(tid)) {
      ui.alert('這個統一編號的檢查碼不正確，請再確認一次。這一項先不儲存。');
    } else if (tid) {
      props.setProperty('COMPANY_TAX_ID', tid);
    }
  }

  ensureResultSheet_();

  var missing = [];
  if (!props.getProperty('GEMINI_API_KEY')) missing.push('Gemini API 金鑰');
  if (!props.getProperty('SOURCE_FOLDER_ID')) missing.push('發票照片資料夾');
  if (missing.length) {
    ui.alert('還缺少：' + missing.join('、') + '\n請再執行一次「初始設定」。');
  } else {
    ui.alert('設定完成！\n\n接下來請按選單「🧾 發票辨識 → ▶️ 辨識資料夾中的新檔案」。\n' +
      '使用的模型：' + getModel_());
  }
}

function extractFolderId_(text) {
  var m = text.match(/folders\/([a-zA-Z0-9_-]+)/) || text.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_-]{15,}$/.test(text)) return text;
  return null;
}

function getModel_() {
  return PropertiesService.getScriptProperties().getProperty('GEMINI_MODEL') || DEFAULT_MODEL;
}

function getInterval_() {
  var v = parseInt(PropertiesService.getScriptProperties().getProperty('REQUEST_INTERVAL_MS'), 10);
  return isNaN(v) ? DEFAULT_INTERVAL_MS : v;
}

// ===== 工作表 =====

function ensureResultSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_RESULT);
  if (!sh) {
    sh = ss.insertSheet(SHEET_RESULT, 0);
  }
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS])
      .setFontWeight('bold').setBackground('#e8eaed');
    sh.setFrozenRows(1);
    sh.setFrozenColumns(2);
    sh.setColumnWidth(COL['品項'], 260);
    sh.setColumnWidth(COL['AI備註'], 200);
    sh.setColumnWidth(COL['自動檢核'], 240);
    sh.setColumnWidth(COL['重複檢查'], 200);
    sh.setColumnWidth(COL['錯誤欄位'], 160);
    // 「發票號碼」「統編」用純文字格式，避免開頭的 0 被吃掉
    sh.getRange(2, COL['發票號碼'], sh.getMaxRows() - 1, 1).setNumberFormat('@');
    sh.getRange(2, COL['賣方統編'], sh.getMaxRows() - 1, 1).setNumberFormat('@');
    sh.getRange(2, COL['買方統編'], sh.getMaxRows() - 1, 1).setNumberFormat('@');
    sh.getRange(2, COL['開立日期'], sh.getMaxRows() - 1, 1).setNumberFormat('@');
    sh.getRange(1, COL['錯誤欄位']).setNote(
      '核對時，把辨識錯的欄位名稱填在這裡，多個用逗號或頓號隔開。\n' +
      '全部正確就留空，只要勾「已核對」。\n\n可填：' + CHECK_FIELDS.join('、'));
  }
  return sh;
}

// ===== 主流程：辨識新檔案 =====

function processNewFiles() {
  var ui = SpreadsheetApp.getUi();
  var props = PropertiesService.getScriptProperties();
  var apiKey = props.getProperty('GEMINI_API_KEY');
  var folderId = props.getProperty('SOURCE_FOLDER_ID');
  if (!apiKey || !folderId) {
    ui.alert('請先執行「⚙️ 初始設定」。');
    return;
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    ui.alert('另一個辨識工作正在進行中，請稍後再試。');
    return;
  }

  try {
    var sh = ensureResultSheet_();
    var done = {};
    if (sh.getLastRow() > 1) {
      sh.getRange(2, COL['檔案ID'], sh.getLastRow() - 1, 1).getValues()
        .forEach(function (r) { if (r[0]) done[r[0]] = true; });
    }

    var queue = [];
    var it = DriveApp.getFolderById(folderId).getFiles();
    while (it.hasNext()) {
      var f = it.next();
      if (!done[f.getId()]) queue.push(f);
    }
    queue.sort(function (a, b) { return a.getName() < b.getName() ? -1 : 1; });

    if (!queue.length) {
      ui.alert('資料夾裡沒有新的檔案。');
      return;
    }

    var start = Date.now();
    var interval = getInterval_();
    var count = 0;
    for (var i = 0; i < queue.length; i++) {
      if (Date.now() - start > MAX_RUNTIME_MS) break;
      if (i > 0 && interval > 0) Utilities.sleep(interval);
      var row = sh.getLastRow() + 1;
      writeRow_(sh, row, queue[i], processFile_(queue[i], apiKey));
      count++;
      SpreadsheetApp.flush();
    }

    refreshDuplicates(true);

    var left = queue.length - count;
    ui.alert('本次處理了 ' + count + ' 個檔案。' +
      (left > 0 ? '\n\n還有 ' + left + ' 個檔案沒處理（超過單次執行時間），請再按一次「▶️ 辨識資料夾中的新檔案」。' : '\n\n全部處理完畢。'));
  } finally {
    lock.releaseLock();
  }
}

function reprocessSelectedRows() {
  var ui = SpreadsheetApp.getUi();
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_RESULT);
  if (!sh || SpreadsheetApp.getActiveSheet().getName() !== SHEET_RESULT) {
    ui.alert('請先在「' + SHEET_RESULT + '」工作表選取要重新辨識的列。');
    return;
  }
  var range = sh.getActiveRange();
  var first = Math.max(2, range.getRow());
  var last = range.getLastRow();
  if (last < first) { ui.alert('請選取資料列（不含標題列）。'); return; }
  var rows = [];
  for (var r = first; r <= last; r++) rows.push(r);
  reprocessRows_(sh, rows);
}

function reprocessFailedRows() {
  var ui = SpreadsheetApp.getUi();
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_RESULT);
  if (!sh || sh.getLastRow() < 2) { ui.alert('還沒有辨識結果。'); return; }
  var checks = sh.getRange(2, COL['自動檢核'], sh.getLastRow() - 1, 1).getValues();
  var rows = [];
  checks.forEach(function (c, i) { if (/^辨識失敗/.test(String(c[0]))) rows.push(i + 2); });
  if (!rows.length) { ui.alert('沒有辨識失敗的列。'); return; }
  reprocessRows_(sh, rows);
}

function reprocessRows_(sh, rows) {
  var ui = SpreadsheetApp.getUi();
  var apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!apiKey) { ui.alert('請先執行「⚙️ 初始設定」。'); return; }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    ui.alert('另一個辨識工作正在進行中，請稍後再試。');
    return;
  }
  try {
    var start = Date.now();
    var interval = getInterval_();
    var count = 0;
    for (var i = 0; i < rows.length; i++) {
      if (Date.now() - start > MAX_RUNTIME_MS) break;
      var r = rows[i];
      var id = sh.getRange(r, COL['檔案ID']).getValue();
      if (!id) continue;
      if (count > 0 && interval > 0) Utilities.sleep(interval);
      var file;
      try {
        file = DriveApp.getFileById(id);
      } catch (e) {
        sh.getRange(r, COL['自動檢核']).setValue('辨識失敗：找不到原始檔案');
        continue;
      }
      writeRow_(sh, r, file, processFile_(file, apiKey));
      count++;
      SpreadsheetApp.flush();
    }
    refreshDuplicates(true);
    var left = rows.length - i;
    ui.alert('重新辨識了 ' + count + ' 列。' +
      (left > 0 ? '\n\n還有 ' + left + ' 列沒處理（超過單次執行時間），請再執行一次。' : ''));
  } finally {
    lock.releaseLock();
  }
}

/**
 * 處理一個檔案，回傳 { data, error, hash }
 */
function processFile_(file, apiKey) {
  var out = { data: null, error: null, hash: '', model: '' };
  try {
    var blob = file.getBlob();
    var bytes = blob.getBytes();
    out.hash = md5Hex_(bytes);

    var mime = normalizeMime_(file.getMimeType(), file.getName());
    if (!SUPPORTED_MIME[mime]) {
      out.error = '不支援的檔案格式（' + file.getMimeType() + '），請改用 JPG、PNG、HEIC 或 PDF';
      return out;
    }
    if (bytes.length > MAX_FILE_BYTES) {
      out.error = '檔案太大（' + Math.round(bytes.length / 1024 / 1024) + 'MB），請縮小後再上傳';
      return out;
    }
    var r = callGemini_(apiKey, mime, Utilities.base64Encode(bytes));
    out.data = r.data;
    out.model = r.model;
  } catch (e) {
    out.error = String(e.message || e);
  }
  return out;
}

function normalizeMime_(mime, name) {
  if (SUPPORTED_MIME[mime]) return mime;
  var ext = (name.split('.').pop() || '').toLowerCase();
  var map = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
    heic: 'image/heic', heif: 'image/heif', pdf: 'application/pdf' };
  return map[ext] || mime;
}

function md5Hex_(bytes) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, bytes)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); })
    .join('');
}

// ===== Gemini =====

var PROMPT = [
  '你是台灣公司財務部的單據辨識助手。請仔細看這張單據（台灣的統一發票、收據或票證），',
  '把資訊依照指定的 JSON 格式輸出。規則：',
  '1. 只填單據上看得到的內容，看不到或沒有的欄位填 null，不要猜測或自行計算補上。',
  '2. 日期一律轉成西元年 YYYY-MM-DD。民國年要加 1911（例如 民國113年5月2日 → 2024-05-02）。',
  '   統一發票上的「113年05-06月」是期別，不是開立日期；請找實際的開立日期。只有期別時填 null，並在 notes 說明。',
  '3. 發票號碼格式為 2 個英文大寫字母加 8 個數字，請去掉中間的「-」或空白，例如 AB-12345678 → AB12345678。',
  '4. 統一編號是 8 位數字。賣方統編通常在店章或「營業人統一編號」旁；買方統編在「買受人」或「統一編號」欄。',
  '5. 金額只填數字，不要逗號或貨幣符號。未稅金額＝銷售額，稅額＝營業稅，總額＝總計（含稅）。',
  '   二聯式、收據通常只有總額，此時未稅金額、稅額填 null。',
  '6. items 逐列列出品名、數量、單價、金額；沒有明細就給空陣列。',
  '7. doc_type 從下列選一個：' + DOC_TYPES.join('、') + '。',
  '8. confidence：整張都看得很清楚填「高」，部分模糊或不確定填「中」，大多看不清楚填「低」。',
  '9. notes：用繁體中文簡短說明不確定的地方、塗改、手寫、照片中有多張單據等情況；沒有就填 null。',
  '   如果照片中有多張單據，只辨識最完整的那一張，並在 notes 註明。'
].join('\n');

var RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    doc_type: { type: 'STRING', enum: DOC_TYPES },
    invoice_number: { type: 'STRING', nullable: true },
    date: { type: 'STRING', nullable: true, description: 'YYYY-MM-DD（西元）' },
    seller_tax_id: { type: 'STRING', nullable: true },
    seller_name: { type: 'STRING', nullable: true },
    buyer_tax_id: { type: 'STRING', nullable: true },
    untaxed_amount: { type: 'NUMBER', nullable: true },
    tax_amount: { type: 'NUMBER', nullable: true },
    total_amount: { type: 'NUMBER', nullable: true },
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          quantity: { type: 'NUMBER', nullable: true },
          unit_price: { type: 'NUMBER', nullable: true },
          amount: { type: 'NUMBER', nullable: true }
        },
        required: ['name']
      }
    },
    confidence: { type: 'STRING', enum: ['高', '中', '低'] },
    notes: { type: 'STRING', nullable: true }
  },
  required: ['doc_type', 'invoice_number', 'date', 'seller_tax_id', 'seller_name',
    'buyer_tax_id', 'untaxed_amount', 'tax_amount', 'total_amount', 'items',
    'confidence', 'notes']
};

function getFallbackModels_() {
  var v = PropertiesService.getScriptProperties().getProperty('GEMINI_FALLBACK_MODELS');
  if (v === null) v = DEFAULT_FALLBACK_MODELS;
  return v.split(',').map(function (m) { return m.trim(); })
    .filter(function (m) { return m && m !== getModel_(); });
}

/**
 * 呼叫 Gemini。主要模型忙碌（503）或超過次數（429）時，重試後改用備用模型。
 * 回傳 { data, model }
 */
function callGemini_(apiKey, mimeType, base64Data) {
  var payload = JSON.stringify({
    contents: [{
      role: 'user',
      parts: [
        { inlineData: { mimeType: mimeType, data: base64Data } },
        { text: PROMPT }
      ]
    }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA
    }
  });

  var models = [getModel_()].concat(getFallbackModels_());
  var lastError = null;
  for (var m = 0; m < models.length; m++) {
    try {
      return { data: callGeminiModel_(apiKey, models[m], payload), model: models[m] };
    } catch (e) {
      lastError = e;
      if (!e.retryable) throw e; // 金鑰錯誤等問題，換模型也沒用
    }
  }
  throw lastError;
}

function callGeminiModel_(apiKey, model, payload) {
  var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(model) + ':generateContent';
  var options = {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': apiKey },
    payload: payload,
    muteHttpExceptions: true
  };

  var waits = [5000, 20000];
  for (var attempt = 0; ; attempt++) {
    var res = UrlFetchApp.fetch(url, options);
    var code = res.getResponseCode();
    var body = res.getContentText();

    if (code === 200) {
      var json = JSON.parse(body);
      var cand = json.candidates && json.candidates[0];
      if (!cand || !cand.content || !cand.content.parts) {
        var reason = (cand && cand.finishReason) ||
          (json.promptFeedback && json.promptFeedback.blockReason) || '未知原因';
        throw new Error('Gemini 沒有回傳結果（' + reason + '）');
      }
      var text = cand.content.parts
        .filter(function (p) { return p.text && !p.thought; })
        .map(function (p) { return p.text; }).join('');
      return JSON.parse(text);
    }

    // 429 = 超過次數限制；5xx = 對方暫時忙碌 → 等一下再試
    var retryable = code === 429 || code >= 500;
    if (retryable && attempt < waits.length) {
      Utilities.sleep(waits[attempt]);
      continue;
    }
    var msg = body;
    try { msg = JSON.parse(body).error.message; } catch (e) { /* 保留原文 */ }
    if (code === 400 && /API key/i.test(msg)) msg = 'API 金鑰無效，請重新執行「初始設定」。' + msg;
    if (code === 404) msg = '找不到模型「' + model + '」，請檢查模型名稱設定。' + msg;
    if (code === 429) msg = '超過 Gemini 免費額度或次數限制，請稍後再試。' + msg;
    if (code === 503) msg = 'Gemini 目前太忙，請稍後再試。' + msg;
    var err = new Error('Gemini 錯誤 ' + code + '（' + model + '）：' + String(msg).slice(0, 300));
    err.retryable = retryable || code === 404; // 模型不存在時也改用備用模型
    throw err;
  }
}

// ===== 寫入一列 =====

function writeRow_(sh, row, file, result) {
  var d = result.data ? normalizeData(result.data) : null;
  var companyTaxId = PropertiesService.getScriptProperties().getProperty('COMPANY_TAX_ID') || '';
  var checks = result.error ? ['辨識失敗：' + result.error] : validateData(d, companyTaxId, new Date());

  var values = [
    new Date(),
    file.getName(),
    d ? d.doc_type : '',
    d ? d.invoice_number : '',
    d ? d.date : '',
    d ? d.seller_tax_id : '',
    d ? d.seller_name : '',
    d ? d.buyer_tax_id : '',
    d ? numOrBlank_(d.untaxed_amount) : '',
    d ? numOrBlank_(d.tax_amount) : '',
    d ? numOrBlank_(d.total_amount) : '',
    d ? formatItems(d.items) : '',
    d ? d.confidence : '',
    d ? notesWithModel_(d.notes, result.model) : '',
    checks.join('\n')
  ];
  sh.getRange(row, 1, 1, values.length).setValues([values]);
  sh.getRange(row, COL['檔案ID']).setValue(file.getId());
  sh.getRange(row, COL['圖片指紋']).setValue(result.hash);

  // 檔名加上原圖連結
  var link = SpreadsheetApp.newRichTextValue().setText(file.getName()).setLinkUrl(file.getUrl()).build();
  sh.getRange(row, COL['檔名']).setRichTextValue(link);

  // 「已核對」用勾選框（重新辨識時保留原本的勾選）
  var cb = sh.getRange(row, COL['已核對']);
  if (cb.getDataValidation() === null) cb.insertCheckboxes();
}

function notesWithModel_(notes, model) {
  var s = notes || '';
  if (model && model !== getModel_()) {
    s = (s ? s + '\n' : '') + '（主要模型忙碌，改用 ' + model + ' 辨識）';
  }
  return s;
}

function numOrBlank_(n) {
  return (n === null || n === undefined || n === '') ? '' : n;
}

// ===== 資料整理與檢核（純函式，可在本機測試） =====

function normalizeData(raw) {
  var d = {};
  d.doc_type = raw.doc_type || '其他';
  d.invoice_number = normalizeInvoiceNumber(raw.invoice_number);
  d.date = normalizeDate(raw.date);
  d.seller_tax_id = normalizeTaxId(raw.seller_tax_id);
  d.seller_name = raw.seller_name ? String(raw.seller_name).trim() : '';
  d.buyer_tax_id = normalizeTaxId(raw.buyer_tax_id);
  d.untaxed_amount = toNumber(raw.untaxed_amount);
  d.tax_amount = toNumber(raw.tax_amount);
  d.total_amount = toNumber(raw.total_amount);
  d.items = Array.isArray(raw.items) ? raw.items : [];
  d.confidence = raw.confidence || '';
  d.notes = raw.notes || '';
  return d;
}

function normalizeInvoiceNumber(s) {
  if (s === null || s === undefined) return '';
  return String(s).toUpperCase().replace(/[\s\-－—_]/g, '');
}

function normalizeTaxId(s) {
  if (s === null || s === undefined) return '';
  return String(s).replace(/[\s\-]/g, '');
}

function normalizeDate(s) {
  if (!s) return '';
  var m = String(s).trim().match(/^(\d{2,4})[\/\-.年](\d{1,2})[\/\-.月](\d{1,2})/);
  if (!m) return String(s).trim();
  var y = parseInt(m[1], 10);
  if (y < 1911) y += 1911; // 民國年
  return y + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
}

function toNumber(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return isNaN(v) ? null : v;
  var n = parseFloat(String(v).replace(/[,\s$元NT]/g, ''));
  return isNaN(n) ? null : n;
}

/**
 * 台灣統一編號檢查碼（財政部 112 年起的新規則：加總能被 5 整除即有效，相容舊規則）
 */
function isValidTaxId(id) {
  if (!/^\d{8}$/.test(id)) return false;
  var w = [1, 2, 1, 2, 1, 2, 4, 1];
  var sum = 0;
  for (var i = 0; i < 8; i++) {
    var p = parseInt(id.charAt(i), 10) * w[i];
    sum += Math.floor(p / 10) + (p % 10);
  }
  if (sum % 5 === 0) return true;
  return id.charAt(6) === '7' && (sum + 1) % 5 === 0;
}

function formatItems(items) {
  if (!items || !items.length) return '';
  return items.map(function (it) {
    var s = it.name || '';
    if (it.quantity !== null && it.quantity !== undefined) s += ' x' + it.quantity;
    if (it.amount !== null && it.amount !== undefined) s += ' = ' + it.amount;
    return s;
  }).join('\n');
}

/**
 * 回傳檢核訊息陣列；空陣列代表全部通過。
 */
function validateData(d, companyTaxId, today) {
  var w = [];
  var isUniform = /發票/.test(d.doc_type); // 統一發票類（應有發票號碼）

  if (d.invoice_number) {
    if (!/^[A-Z]{2}\d{8}$/.test(d.invoice_number)) w.push('發票號碼格式不對（應為 2 個英文字母＋8 個數字）');
  } else if (isUniform) {
    w.push('統一發票卻沒有讀到發票號碼');
  }

  if (d.seller_tax_id) {
    if (!isValidTaxId(d.seller_tax_id)) w.push('賣方統編檢查碼不正確');
  } else if (isUniform) {
    w.push('沒有讀到賣方統編');
  }

  if (d.buyer_tax_id && !isValidTaxId(d.buyer_tax_id)) w.push('買方統編檢查碼不正確');
  if (d.doc_type === '三聯式發票' && companyTaxId) {
    if (!d.buyer_tax_id) w.push('三聯式發票沒有讀到買方統編');
    else if (d.buyer_tax_id !== companyTaxId) w.push('買方統編不是公司統編（' + companyTaxId + '）');
  }

  if (!d.date) {
    w.push('沒有讀到開立日期');
  } else if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date)) {
    w.push('日期格式無法判讀');
  } else {
    var dt = new Date(d.date + 'T00:00:00');
    var parts = d.date.split('-');
    if (isNaN(dt.getTime()) || dt.getMonth() + 1 !== parseInt(parts[1], 10)) {
      w.push('日期不存在');
    } else {
      var days = (today.getTime() - dt.getTime()) / 86400000;
      if (days < -1) w.push('開立日期在未來');
      else if (days > 365) w.push('開立日期超過一年');
    }
  }

  if (d.total_amount === null) {
    w.push('沒有讀到總額');
  } else if (d.total_amount <= 0) {
    w.push('總額不是正數');
  }

  if (d.untaxed_amount !== null && d.tax_amount !== null && d.total_amount !== null) {
    if (Math.abs(d.untaxed_amount + d.tax_amount - d.total_amount) > 1) {
      w.push('未稅金額＋稅額 ≠ 總額');
    }
    if (d.untaxed_amount > 0 && Math.abs(d.untaxed_amount * 0.05 - d.tax_amount) > 1 && d.tax_amount !== 0) {
      w.push('稅額不是 5%（請確認是否為特種稅額或零稅率）');
    }
  }

  var amounts = (d.items || []).map(function (it) { return toNumber(it.amount); });
  if (amounts.length && amounts.every(function (a) { return a !== null; }) && d.total_amount !== null) {
    var sum = amounts.reduce(function (a, b) { return a + b; }, 0);
    var okTotal = Math.abs(sum - d.total_amount) <= 1;
    var okUntaxed = d.untaxed_amount !== null && Math.abs(sum - d.untaxed_amount) <= 1;
    if (!okTotal && !okUntaxed) w.push('品項金額加總（' + sum + '）與總額不符');
  }

  if (d.confidence === '低') w.push('AI 表示看不清楚');
  return w;
}

/**
 * 找出重複。rows: [{ invoice_number, seller_tax_id, date, total_amount, hash }]
 * 回傳同長度的陣列，每格是 { level: ''|'重複'|'疑似重複', text }
 * rowOffset：第一筆資料在試算表上的列號（用來顯示「與第 N 列相同」）
 */
function findDuplicates(rows, rowOffset) {
  var byHash = {}, byNo = {}, byCombo = {};
  rows.forEach(function (r, i) {
    if (r.hash) (byHash[r.hash] = byHash[r.hash] || []).push(i);
    var no = normalizeInvoiceNumber(r.invoice_number);
    if (no) (byNo[no] = byNo[no] || []).push(i);
    var total = toNumber(r.total_amount);
    if (r.seller_tax_id && r.date && total !== null) {
      var key = normalizeTaxId(r.seller_tax_id) + '|' + normalizeDate(r.date) + '|' + total;
      (byCombo[key] = byCombo[key] || []).push(i);
    }
  });

  function others(list, i) {
    return list.filter(function (j) { return j !== i; })
      .map(function (j) { return j + rowOffset; }).join('、');
  }

  return rows.map(function (r, i) {
    var msgs = [], level = '';
    var h = r.hash && byHash[r.hash];
    if (h && h.length > 1) { level = '重複'; msgs.push('同一個檔案重複上傳（第 ' + others(h, i) + ' 列）'); }
    var no = normalizeInvoiceNumber(r.invoice_number);
    var n = no && byNo[no];
    if (n && n.length > 1) { level = '重複'; msgs.push('發票號碼相同（第 ' + others(n, i) + ' 列）'); }
    var total = toNumber(r.total_amount);
    if (r.seller_tax_id && r.date && total !== null) {
      var c = byCombo[normalizeTaxId(r.seller_tax_id) + '|' + normalizeDate(r.date) + '|' + total];
      if (c && c.length > 1 && !(n && n.length > 1)) {
        if (!level) level = '疑似重複';
        msgs.push('賣方、日期、金額都相同（第 ' + others(c, i) + ' 列）');
      }
    }
    return { level: level, text: msgs.join('\n') };
  });
}

function decideStatus(checkText, dupLevel) {
  if (/^辨識失敗/.test(checkText || '')) return '辨識失敗';
  if (dupLevel === '重複') return '重複';
  if (dupLevel === '疑似重複' || checkText) return '待確認';
  return '正常';
}

// ===== 重複檢查與狀態 =====

function refreshDuplicates(silent) {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_RESULT);
  if (!sh || sh.getLastRow() < 2) return;
  var n = sh.getLastRow() - 1;
  var data = sh.getRange(2, 1, n, HEADERS.length).getValues();

  var rows = data.map(function (r) {
    return {
      invoice_number: r[COL['發票號碼'] - 1],
      seller_tax_id: String(r[COL['賣方統編'] - 1] || ''),
      date: dateCellToString_(r[COL['開立日期'] - 1]),
      total_amount: r[COL['總額'] - 1],
      hash: r[COL['圖片指紋'] - 1]
    };
  });
  var dups = findDuplicates(rows, 2);

  var dupCol = [], statusCol = [], colors = [];
  var colorMap = { '正常': '#d9ead3', '待確認': '#fff2cc', '重複': '#f4cccc', '辨識失敗': '#ead1dc' };
  for (var i = 0; i < n; i++) {
    var status = decideStatus(String(data[i][COL['自動檢核'] - 1] || ''), dups[i].level);
    dupCol.push([dups[i].text]);
    statusCol.push([status]);
    colors.push([colorMap[status]]);
  }
  sh.getRange(2, COL['重複檢查'], n, 1).setValues(dupCol);
  sh.getRange(2, COL['狀態'], n, 1).setValues(statusCol).setBackgrounds(colors);

  if (silent !== true) SpreadsheetApp.getUi().alert('重複檢查完成。');
}

function dateCellToString_(v) {
  if (v instanceof Date) {
    return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return String(v || '');
}

// ===== 正確率統計 =====

/**
 * rows: [{ checked: bool, wrong: '發票號碼、總額', docType }]
 */
function calcAccuracy(rows) {
  var checked = rows.filter(function (r) { return r.checked; });
  var errors = {};
  CHECK_FIELDS.forEach(function (f) { errors[f] = 0; });
  var unknown = {};
  var allCorrect = 0;
  var byType = {};

  checked.forEach(function (r) {
    var names = String(r.wrong || '').split(/[,，、;；\s]+/).filter(function (s) { return s; });
    var valid = names.filter(function (s) { return errors.hasOwnProperty(s); });
    names.forEach(function (s) { if (!errors.hasOwnProperty(s)) unknown[s] = true; });
    valid.forEach(function (s) { errors[s]++; });
    var ok = valid.length === 0 && names.length === 0;
    if (ok) allCorrect++;
    var t = r.docType || '（未知）';
    byType[t] = byType[t] || { total: 0, ok: 0 };
    byType[t].total++;
    if (ok) byType[t].ok++;
  });

  return {
    checked: checked.length,
    total: rows.length,
    allCorrect: allCorrect,
    fields: CHECK_FIELDS.map(function (f) {
      return { field: f, errors: errors[f], accuracy: checked.length ? 1 - errors[f] / checked.length : null };
    }),
    byType: byType,
    unknown: Object.keys(unknown)
  };
}

function computeAccuracy() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_RESULT);
  var ui = SpreadsheetApp.getUi();
  if (!sh || sh.getLastRow() < 2) { ui.alert('還沒有辨識結果。'); return; }

  var data = sh.getRange(2, 1, sh.getLastRow() - 1, HEADERS.length).getValues();
  var rows = data.map(function (r) {
    return {
      checked: r[COL['已核對'] - 1] === true,
      wrong: r[COL['錯誤欄位'] - 1],
      docType: r[COL['單據類型'] - 1]
    };
  });
  var s = calcAccuracy(rows);
  if (!s.checked) { ui.alert('還沒有任何一列勾選「已核對」。'); return; }

  var out = ss.getSheetByName(SHEET_STATS) || ss.insertSheet(SHEET_STATS);
  out.clear();
  var lines = [];
  lines.push(['計算時間', new Date(), '']);
  lines.push(['使用模型', getModel_(), '']);
  lines.push(['已核對張數', s.checked + ' / ' + s.total, '']);
  lines.push(['整張全部正確', s.allCorrect, s.allCorrect / s.checked]);
  lines.push(['', '', '']);
  lines.push(['欄位', '錯誤張數', '正確率']);
  s.fields.forEach(function (f) { lines.push([f.field, f.errors, f.accuracy]); });
  lines.push(['', '', '']);
  lines.push(['單據類型', '已核對張數', '整張全對比例']);
  Object.keys(s.byType).forEach(function (t) {
    lines.push([t, s.byType[t].total, s.byType[t].ok / s.byType[t].total]);
  });
  if (s.unknown.length) {
    lines.push(['', '', '']);
    lines.push(['⚠️ 看不懂的欄位名稱', s.unknown.join('、'), '']);
  }
  out.getRange(1, 1, lines.length, 3).setValues(lines);
  out.getRange(1, 3, lines.length, 1).setNumberFormat('0.0%');
  out.getRange(6, 1, 1, 3).setFontWeight('bold').setBackground('#e8eaed');
  out.getRange(7 + s.fields.length + 1, 1, 1, 3).setFontWeight('bold').setBackground('#e8eaed');
  out.setColumnWidth(1, 180);
  out.setColumnWidth(2, 160);
  ss.setActiveSheet(out);
}

// 讓本機 Node.js 測試可以載入純函式（Apps Script 環境沒有 module，這段不會執行）
if (typeof module !== 'undefined') {
  module.exports = {
    isValidTaxId: isValidTaxId,
    normalizeData: normalizeData,
    normalizeDate: normalizeDate,
    normalizeInvoiceNumber: normalizeInvoiceNumber,
    validateData: validateData,
    findDuplicates: findDuplicates,
    decideStatus: decideStatus,
    calcAccuracy: calcAccuracy,
    formatItems: formatItems,
    extractFolderId_: extractFolderId_
  };
}
