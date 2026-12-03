// 本機測試 Code.gs 裡的純函式（不會呼叫 Gemini 或 Google）
// 執行：node invoice-ocr-test/test/test.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const code = fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8');
const sandbox = { module: { exports: {} } };
vm.runInNewContext(code, sandbox, { filename: 'Code.gs' });
const g = sandbox.module.exports;

let passed = 0;
function t(name, fn) {
  try { fn(); passed++; } catch (e) { console.error('✗ ' + name + '\n  ' + e.message); process.exitCode = 1; }
}

// 統一編號檢查碼
t('有效統編', () => {
  ['04595257', '22099131', '12345675', '10458575'].forEach(id => assert.ok(g.isValidTaxId(id), id));
});
t('第 7 碼為 7 的特例', () => {
  assert.ok(g.isValidTaxId('10458574')); // sum+1 可被 5 整除
});
t('無效統編', () => {
  ['04595258', '1234567', 'ABCDEFGH', '00000001'].forEach(id => assert.ok(!g.isValidTaxId(id), id));
});

// 正規化
t('發票號碼去除分隔', () => {
  assert.strictEqual(g.normalizeInvoiceNumber('ab-1234 5678'), 'AB12345678');
  assert.strictEqual(g.normalizeInvoiceNumber(null), '');
});
t('日期：西元與民國', () => {
  assert.strictEqual(g.normalizeDate('2024-5-2'), '2024-05-02');
  assert.strictEqual(g.normalizeDate('113/05/02'), '2024-05-02');
  assert.strictEqual(g.normalizeDate('113年5月2日'), '2024-05-02');
  assert.strictEqual(g.normalizeDate(''), '');
});
t('金額字串轉數字', () => {
  const d = g.normalizeData({ doc_type: '收據', total_amount: '1,250元', items: null });
  assert.strictEqual(d.total_amount, 1250);
  assert.deepStrictEqual(Array.from(d.items), []);
});

// 檢核
const today = new Date('2026-12-03T00:00:00');
const good = g.normalizeData({
  doc_type: '三聯式發票', invoice_number: 'AB12345678', date: '2026-11-20',
  seller_tax_id: '04595257', seller_name: '某某公司', buyer_tax_id: '22099131',
  untaxed_amount: 1000, tax_amount: 50, total_amount: 1050,
  items: [{ name: 'A4 紙', quantity: 10, amount: 1000 }], confidence: '高', notes: null
});
t('正常的三聯式發票通過檢核', () => {
  assert.deepStrictEqual(Array.from(g.validateData(good, '22099131', today)), []);
});
t('買方統編不是公司', () => {
  const w = g.validateData(good, '04595257', today);
  assert.ok(w.some(s => s.includes('買方統編不是公司統編')));
});
t('金額對不起來', () => {
  const d = Object.assign({}, good, { tax_amount: 80 });
  const w = g.validateData(d, '', today);
  assert.ok(w.some(s => s.includes('≠ 總額')));
  assert.ok(w.some(s => s.includes('5%')));
});
t('發票號碼格式錯、日期在未來', () => {
  const d = Object.assign({}, good, { invoice_number: 'A1234567', date: '2027-01-10' });
  const w = g.validateData(d, '', today);
  assert.ok(w.some(s => s.includes('發票號碼格式')));
  assert.ok(w.some(s => s.includes('未來')));
});
t('日期不存在', () => {
  const d = Object.assign({}, good, { date: '2026-02-30' });
  assert.ok(g.validateData(d, '', today).some(s => s.includes('日期不存在')));
});
t('收據沒有發票號碼不算錯', () => {
  const d = g.normalizeData({ doc_type: '收據', date: '2026-11-01', total_amount: 300, items: [], confidence: '中' });
  assert.deepStrictEqual(Array.from(g.validateData(d, '22099131', today)), []);
});
t('品項加總不符', () => {
  const d = Object.assign({}, good, { items: [{ name: 'x', amount: 500 }] });
  assert.ok(g.validateData(d, '', today).some(s => s.includes('品項金額加總')));
});

// 重複檢查
t('重複與疑似重複', () => {
  const rows = [
    { invoice_number: 'AB12345678', seller_tax_id: '04595257', date: '2026-11-20', total_amount: 1050, hash: 'h1' },
    { invoice_number: 'AB-12345678', seller_tax_id: '04595257', date: '2026-11-20', total_amount: 1050, hash: 'h2' },
    { invoice_number: '', seller_tax_id: '22099131', date: '2026-11-01', total_amount: 300, hash: 'h3' },
    { invoice_number: '', seller_tax_id: '22099131', date: '2026-11-01', total_amount: 300, hash: 'h4' },
    { invoice_number: '', seller_tax_id: '', date: '', total_amount: '', hash: 'h3' },
    { invoice_number: 'CD00000001', seller_tax_id: '', date: '', total_amount: 10, hash: 'h6' }
  ];
  const r = g.findDuplicates(rows, 2);
  assert.strictEqual(r[0].level, '重複');
  assert.ok(r[0].text.includes('第 3 列'));
  assert.strictEqual(r[2].level, '重複'); // 與第 6 列同一個檔案
  assert.strictEqual(r[3].level, '疑似重複');
  assert.strictEqual(r[4].level, '重複');
  assert.strictEqual(r[5].level, '');
});
t('狀態判斷', () => {
  assert.strictEqual(g.decideStatus('辨識失敗：xx', ''), '辨識失敗');
  assert.strictEqual(g.decideStatus('', '重複'), '重複');
  assert.strictEqual(g.decideStatus('', '疑似重複'), '待確認');
  assert.strictEqual(g.decideStatus('沒有讀到總額', ''), '待確認');
  assert.strictEqual(g.decideStatus('', ''), '正常');
});

// 正確率
t('正確率計算', () => {
  const s = g.calcAccuracy([
    { checked: true, wrong: '', docType: '收據' },
    { checked: true, wrong: '總額、品項', docType: '收據' },
    { checked: true, wrong: '總額,金額', docType: '三聯式發票' },
    { checked: false, wrong: '發票號碼', docType: '收據' }
  ]);
  assert.strictEqual(s.checked, 3);
  assert.strictEqual(s.allCorrect, 1);
  const total = s.fields.find(f => f.field === '總額');
  assert.strictEqual(total.errors, 2);
  assert.ok(Math.abs(total.accuracy - 1 / 3) < 1e-9);
  assert.strictEqual(s.fields.find(f => f.field === '發票號碼').errors, 0);
  assert.deepStrictEqual(Array.from(s.unknown), ['金額']);
  assert.strictEqual(s.byType['收據'].ok, 1);
});

t('資料夾網址解析', () => {
  assert.strictEqual(g.extractFolderId_('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQ?usp=sharing'), '1AbCdEfGhIjKlMnOpQ');
  assert.strictEqual(g.extractFolderId_('hello'), null);
});

console.log(passed + ' 項測試通過' + (process.exitCode ? '，有失敗項目' : ''));
