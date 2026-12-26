/**
 * LINEボトル同期（Cloudflare ⇄ シート）。Code.gs・Line.gs・RealBottle.gs と同じプロジェクトに足すだけ。ほかのファイルは直しません。
 *
 * ・お客さんの記録（顧客・ボトル・履歴）の本体は Cloudflare。5分ごとに、増えた・変わった分だけをシートに写します。
 *   - 顧客・履歴：シートに無い行を下に足すだけ（今の行は消さない・書き換えない）
 *   - ボトル：ボトルIDで探して、購入量・残り・最終利用日時を書き換え。無ければ下に足す
 *   - 履歴の K列（提供済み）の「済」には触りません
 * ・メニュー・設定はシートが正。同期のたびにシートの中身を Cloudflare に送ります（直すと最大5分で反映）。
 *
 * スクリプト プロパティ（プロジェクトの設定 → スクリプト プロパティ）に次の2つを登録します。
 *   CF_URL    … Cloudflare の API の URL（https://uotoku-bottle-api.○○.workers.dev の形。最後の / は無し）
 *   SYNC_KEY  … 同期用の合言葉（Cloudflare 側の SYNC_KEY と同じ値）
 * CF_SYNC_REV（どこまで写したかの番号）と CF_LIVE（本番に切り替えた印）は自動で入ります。消さないでください。
 *
 * 実行するもの（エディタの上の関数を選んで「実行」）
 *   cfMakeKey      … 同期用の合言葉を作って SYNC_KEY に入れる（最初に1回。値はスクリプト プロパティの画面で見てコピー）
 *   cfCheck        … つながるかの確認だけ（何も書きません）
 *   cfImportAll    … 移行のとき1回だけ。シートの台帳をまるごと Cloudflare に送る（Cloudflare 側の中身は入れ替え）
 *   cfSetupTrigger … 5分ごとの同期を始める
 *   cfSync         … 今すぐ1回同期する（戻すときの前にも使う）
 *   cfStopTrigger  … 5分ごとの同期を止める
 *   cfResetAll     … 本番開始のとき：テストの記録（顧客・ボトル・履歴）を Cloudflare とシートの両方から消す。
 *                    台帳のコピーを先に作ってから消します。メニュー・設定・リアルボトルは残します。
 *                    動かすには、スクリプト プロパティに CF_RESET_CONFIRM ＝ 全部消す を入れてから実行（終わると自動で消えます）
 */

var CF_SHEETS = { customers: '顧客', bottles: 'ボトル', history: '履歴', menu: 'メニュー', settings: '設定' };

function cfProps_() {
  var p = PropertiesService.getScriptProperties();
  var url = String(p.getProperty('CF_URL') || '').replace(/\/+$/, '');
  var key = String(p.getProperty('SYNC_KEY') || '');
  if (!/^https:\/\//.test(url) || !key) throw new Error('スクリプト プロパティに CF_URL と SYNC_KEY を入れてください。');
  return { p: p, url: url, key: key };
}

function cfPost_(path, body) {
  var c = cfProps_();
  body.key = c.key;
  var res = UrlFetchApp.fetch(c.url + path, {
    method: 'post', contentType: 'text/plain;charset=utf-8', muteHttpExceptions: true, payload: JSON.stringify(body)
  });
  var code = res.getResponseCode();
  if (code !== 200) throw new Error('Cloudflare から ' + code + ' が返りました（' + path + '）。CF_URL と SYNC_KEY を確かめてください。');
  return JSON.parse(res.getContentText());
}

function cfRows_(name) {
  var sh = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sh) throw new Error('シート「' + name + '」がありません。');
  return sh.getDataRange().getValues().slice(1).map(function (r) {
    return r.map(function (v) { return v instanceof Date ? fmt_(v) : v; });
  });
}

/** 同期用の合言葉（長いでたらめな文字）を作って SYNC_KEY に入れる。ログには出しません */
function cfMakeKey() {
  var p = PropertiesService.getScriptProperties();
  if (p.getProperty('SYNC_KEY')) { console.log('SYNC_KEY はもう入っています（作り直しはしません）。'); return; }
  p.setProperty('SYNC_KEY', (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''));
  console.log('SYNC_KEY を作りました。プロジェクトの設定 → スクリプト プロパティで値をコピーして、Cloudflare に入れてください。');
}

/** つながるかの確認だけ */
function cfCheck() {
  var c = cfProps_();
  var res = UrlFetchApp.fetch(c.url + '/', { muteHttpExceptions: true });
  console.log('Cloudflare: ' + res.getResponseCode() + ' ' + res.getContentText());
  var r = cfPost_('/sync', { since: Number(c.p.getProperty('CF_SYNC_REV')) || 0 });
  console.log('同期の確認OK。Cloudflare の番号 ' + r.rev + '、未反映 顧客' + r.customers.length + '・ボトル' + r.bottles.length + '・履歴' + r.history.length);
}

/** 移行のとき1回だけ：シートの台帳をまるごと Cloudflare に送る */
function cfImportAll() {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    // 本番に切り替えた後（CF_LIVE=yes）に押してしまったときは、先に Cloudflare の注文をシートへ写してから送る（取りこぼし防止）。
    // 切り替え前の試しの注文はシートに写さない（試しの記録で台帳を汚さないため）
    if (PropertiesService.getScriptProperties().getProperty('CF_LIVE') === 'yes') cfSyncInner_();
    var r = cfPost_('/import', {
      customers: cfRows_(CF_SHEETS.customers), bottles: cfRows_(CF_SHEETS.bottles), history: cfRows_(CF_SHEETS.history),
      menu: cfRows_(CF_SHEETS.menu), settings: cfRows_(CF_SHEETS.settings)
    });
    PropertiesService.getScriptProperties().setProperty('CF_SYNC_REV', String(r.rev));
    console.log('送りました：顧客 ' + r.customers + '人、ボトル ' + r.bottles + '本、履歴 ' + r.history + '行');
  } finally { lock.releaseLock(); }
}

/** 5分ごとの同期（トリガーから） */
function cfSync() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return; // 前の同期がまだ動いていたら今回は休む
  try { cfSyncInner_(); } finally { lock.releaseLock(); }
}

function cfSyncInner_() {
  var c = cfProps_();
  var since = Number(c.p.getProperty('CF_SYNC_REV')) || 0;
  var r = cfPost_('/sync', { since: since, menu: cfRows_(CF_SHEETS.menu), settings: cfRows_(CF_SHEETS.settings) });
  var ss = SpreadsheetApp.getActive();
  cfAppendMissing_(ss.getSheetByName(CF_SHEETS.customers), r.customers, function (v) { return String(v); }, [1]);
  cfApplyBottles_(ss.getSheetByName(CF_SHEETS.bottles), r.bottles);
  cfAppendMissing_(ss.getSheetByName(CF_SHEETS.history), r.history, function (v) { return String(Number(v)); }, [3]);
  if (r.rev !== since) c.p.setProperty('CF_SYNC_REV', String(r.rev));
  if (r.customers.length || r.bottles.length || r.history.length) {
    console.log('写しました：顧客 ' + r.customers.length + '、ボトル ' + r.bottles.length + '、履歴 ' + r.history.length);
  }
}

/** 1列目（ID）がシートに無い行だけを下に足す。textCols は「=」などで始まっても式にしない列（0から数える） */
function cfAppendMissing_(sh, rows, keyOf, textCols) {
  if (!rows.length) return;
  var have = {};
  sh.getRange(1, 1, Math.max(sh.getLastRow(), 1), 1).getValues().forEach(function (r) { have[keyOf(r[0])] = true; });
  var add = rows.filter(function (r) { return !have[keyOf(r[0])]; }).map(function (r) {
    return r.map(function (v, i) { return textCols.indexOf(i) >= 0 ? cellText_(v) : v; });
  });
  if (add.length) sh.getRange(sh.getLastRow() + 1, 1, add.length, add[0].length).setValues(add);
}

/** ボトル：IDで探して 購入量(E)・残り(F)・最終利用日時(H) を書き換え、無ければ下に足す */
function cfApplyBottles_(sh, rows) {
  if (!rows.length) return;
  var ids = sh.getRange(1, 1, Math.max(sh.getLastRow(), 1), 1).getValues().map(function (r) { return String(r[0]); });
  var add = [];
  rows.forEach(function (r) {
    var at = ids.indexOf(String(r[0]));
    if (at > 0) {
      sh.getRange(at + 1, 5, 1, 2).setValues([[r[4], r[5]]]);
      sh.getRange(at + 1, 8).setValue(r[7]);
    } else {
      add.push([r[0], r[1], cellText_(r[2]), r[3], r[4], r[5], r[6], r[7]]);
    }
  });
  if (add.length) sh.getRange(sh.getLastRow() + 1, 1, add.length, 8).setValues(add);
}

/** 5分ごとの同期を始める（同じものが2つできないよう、先に消してから作る） */
function cfSetupTrigger() {
  cfStopTrigger();
  ScriptApp.newTrigger('cfSync').timeBased().everyMinutes(5).create();
  PropertiesService.getScriptProperties().setProperty('CF_LIVE', 'yes');
  console.log('5分ごとの同期を始めました。');
}

function cfStopTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'cfSync') ScriptApp.deleteTrigger(t); });
}

/**
 * 本番開始のとき：テストの記録（顧客・ボトル・履歴）を全部消す。
 * 順番：①5分ごとの同期を止める ②台帳をまるごとコピー（バックアップ） ③Cloudflare を消す ④シートの3枚の中身（見出しの下）を消す ⑤同期を再開
 * Cloudflare で失敗したら、シートには触りません。メニュー・設定・リアルボトル・お客さん別は残します。
 */
function cfResetAll() {
  var p = PropertiesService.getScriptProperties();
  if (p.getProperty('CF_RESET_CONFIRM') !== '全部消す') {
    throw new Error('消す前の確認：スクリプト プロパティに CF_RESET_CONFIRM ＝ 全部消す を入れてから、もう一度実行してください。');
  }
  p.deleteProperty('CF_RESET_CONFIRM'); // 1回きり
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  var hadTrigger = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'cfSync'; });
  try {
    cfStopTrigger();
    var ss = SpreadsheetApp.getActive();
    var name = ss.getName() + '_バックアップ_' + Utilities.formatDate(new Date(), TZ, 'yyyyMMdd_HHmm');
    var copy = ss.copy(name);
    console.log('バックアップを作りました：「' + name + '」（ドライブのマイドライブ）' + copy.getUrl());
    var r = cfPost_('/reset', { confirm: '顧客・ボトル・履歴を全部消す' });
    console.log('Cloudflare から消しました：顧客 ' + r.customers + '人、ボトル ' + r.bottles + '本、履歴 ' + r.history + '行');
    [CF_SHEETS.customers, CF_SHEETS.bottles, CF_SHEETS.history].forEach(function (n) {
      var sh = ss.getSheetByName(n);
      var last = sh.getLastRow();
      if (last > 1) sh.getRange(2, 1, last - 1, sh.getLastColumn()).clearContent();
    });
    p.setProperty('CF_SYNC_REV', String(r.rev));
    console.log('シートの「顧客」「ボトル」「履歴」の中身を消しました（見出しは残しています）。');
  } finally {
    if (hadTrigger) cfSetupTrigger();
    lock.releaseLock();
  }
}
