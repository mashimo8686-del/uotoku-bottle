/**
 * うお徳 LINEボトル の API（Cloudflare Workers + D1）100ml 500円の量り売り
 *
 * Apps Script（Code.gs・Line.gs）のお客さん向けの処理を、同じ呼び方・同じ返し方でここに移したもの。
 *   POST /           … 注文画面からの呼び出し { fn, args } → { ok } か { error }
 *   POST /webhook    … LINE からの通知（お客さんの発言への自動返信）
 *   POST /sync       … Apps Script の同期（メニュー・設定をシートから受け取り、増えた記録を返す）
 *   POST /import     … 移行のとき1回だけ。シートの台帳をまるごと受け取る（今の中身は入れ替え）
 *   POST /reset      … 本番開始のとき：顧客・ボトル・履歴を全部消す（メニュー・設定は残す）。合言葉＋確認の文字が要る
 *   GET  /           … 動いているかの確認（"ok" を返すだけ）
 *   GET  /speed      … 速さくらべの画面（スマホで開くと、今の Apps Script とこの Cloudflare に同じ読み込みを送って時間を並べる）
 *
 * リアルボトル（staffReal…）は Apps Script のままなので、ここにはありません。
 * 値（チャネルIDやトークン）は Cloudflare の画面で入れます（wrangler.toml の説明を参照）。
 */

const ML_STEP = 100;
const CUPS_PER_100 = 3;
const ORDER_ML = [100, 200, 300];
const DEFAULT_MAX_ML = 1800;
const MAX_KEY = '1回の購入上限(ml)';
const SESSION_SECONDS = 6 * 60 * 60;
const NAME_MAX = 30;
const LINE_ORDER_TAG = '【トクトクボトル ご注文】';
const LINE_ASK_WORDS = ['残量', '履歴', 'ボトル'];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)`,
  `INSERT OR IGNORE INTO meta (k, v) VALUES ('rev', 0)`,
  `CREATE TABLE IF NOT EXISTS customers (key TEXT PRIMARY KEY, name TEXT NOT NULL, birth_hash TEXT NOT NULL DEFAULT '', registered_at TEXT NOT NULL DEFAULT '', agreed_at TEXT NOT NULL DEFAULT '', rev INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS bottles (id TEXT PRIMARY KEY, key TEXT NOT NULL, name TEXT NOT NULL, bottle_name TEXT NOT NULL, total INTEGER NOT NULL, remain INTEGER NOT NULL, purchased TEXT NOT NULL, last_used TEXT NOT NULL, pos INTEGER NOT NULL, rev INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS bottles_key ON bottles (key)`,
  `CREATE TABLE IF NOT EXISTS history (no INTEGER PRIMARY KEY, date TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, bottle_id TEXT NOT NULL, bottle_name TEXT NOT NULL, ml INTEGER NOT NULL, price INTEGER NOT NULL, remain INTEGER NOT NULL, served TEXT NOT NULL DEFAULT '', code TEXT NOT NULL DEFAULT '', rev INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS history_key ON history (key)`,
  `CREATE TABLE IF NOT EXISTS menu (pos INTEGER PRIMARY KEY, name TEXT NOT NULL, unit_price INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS settings (pos INTEGER PRIMARY KEY, k TEXT NOT NULL, v TEXT NOT NULL)`
];
// 書き込みのたびに通し番号（rev）を1つ進め、書いた行にその番号を付ける。同期は「前回の番号より後」を取りに来る
const BUMP = `UPDATE meta SET v = v + 1 WHERE k = 'rev'`;
const REV = `(SELECT v FROM meta WHERE k = 'rev')`;

class UserError extends Error {} // お客さんにそのまま見せてよい日本語の案内

let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) schemaReady = env.DB.batch(SCHEMA.map((q) => env.DB.prepare(q))).catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });
    if (request.method === 'GET') return url.pathname === '/speed' ? speedPage() : text('ok');
    if (request.method !== 'POST') return text('', 405);
    const raw = await request.text();
    await ensureSchema(env);
    if (url.pathname === '/webhook') return handleWebhook(env, raw, request.headers.get('x-line-signature') || '');
    if (url.pathname === '/sync') return handleSync(env, raw);
    if (url.pathname === '/import') return handleImport(env, raw);
    if (url.pathname === '/reset') return handleReset(env, raw);
    return handleApi(env, raw);
  }
};

// ---------- 注文画面からの呼び出し ----------

const API = { getMenu, lineStart, lineLogin, lineRegister, getMyPage, orderFromKeep, buyBottle };

async function handleApi(env, raw) {
  let body;
  try { body = JSON.parse(raw || '{}'); } catch (e) { return json({ error: '使えない操作です。' }); }
  try {
    const fn = Object.prototype.hasOwnProperty.call(API, body.fn) ? API[body.fn] : null;
    if (!fn) throw new UserError('使えない操作です。');
    const ok = await fn(env, ...(Array.isArray(body.args) ? body.args : []));
    return json({ ok });
  } catch (err) {
    return json({ error: publicError(err) });
  }
}

function publicError(err) {
  const m = String((err && err.message) || err);
  if (m === 'SESSION_EXPIRED') return m;
  if (err instanceof UserError) return m;
  console.error(err && err.stack ? err.stack : m);
  return 'うまく処理できませんでした。少し時間をおいてもう一度お試しください。';
}

async function getMenu(env) {
  const [set, bottles] = await Promise.all([readSettings(env), readMenu(env)]);
  return menuFrom(set, bottles);
}

function menuFrom(set, bottles) {
  const max = Number(set[MAX_KEY]);
  return {
    shopName: set['店舗名'] || 'うお徳',
    maxBuyMl: max >= ML_STEP ? Math.floor(max / ML_STEP) * ML_STEP : DEFAULT_MAX_ML,
    orderMl: ORDER_ML.slice(),
    cupsPer100: CUPS_PER_100,
    bottles
  };
}

/** LINE で開いたときの最初の読み込み（メニュー・本人確認・マイページを1回で）。返す形は Apps Script と同じ */
async function lineStart(env, idToken) {
  const who = await lineVerify(env, idToken);
  const key = 'line:' + who.sub;
  const db = env.DB;
  const res = await db.batch([
    db.prepare(`SELECT name FROM customers WHERE key = ?`).bind(key),
    db.prepare(`SELECT k, v FROM settings ORDER BY pos`),
    db.prepare(`SELECT name, unit_price FROM menu ORDER BY pos`),
    db.prepare(`SELECT * FROM bottles WHERE key = ? ORDER BY pos`).bind(key),
    db.prepare(`SELECT * FROM history WHERE key = ? ORDER BY no DESC`).bind(key)
  ]);
  const cust = res[0].results[0] || null;
  const menu = menuFrom(settingsObj(res[1].results), menuRows(res[2].results));
  const r = { token: await newSession(env, key), registered: !!cust, name: cust ? cust.name : who.name, menu };
  if (cust) r.my = { name: cust.name, email: key, bottles: sortBottles(res[3].results.map(bottleObj)), history: res[4].results.map(historyObj) };
  return r;
}

async function lineLogin(env, idToken) {
  const who = await lineVerify(env, idToken);
  const key = 'line:' + who.sub;
  const c = await findCustomer(env, key);
  return { token: await newSession(env, key), registered: !!c, name: c ? c.name : who.name };
}

async function getMyPage(env, token) {
  const key = await requireSession(env, token);
  const db = env.DB;
  const res = await db.batch([
    db.prepare(`SELECT name FROM customers WHERE key = ?`).bind(key),
    db.prepare(`SELECT * FROM bottles WHERE key = ? ORDER BY pos`).bind(key),
    db.prepare(`SELECT * FROM history WHERE key = ? ORDER BY no DESC`).bind(key)
  ]);
  const c = res[0].results[0];
  if (!c) throw new UserError('ご登録が見つかりません。トーク画面のメニューから開き直してください。');
  return { name: c.name, email: key, bottles: sortBottles(res[1].results.map(bottleObj)), history: res[2].results.map(historyObj) };
}

/** LINE のお客様の新規登録（名前と同意だけ。昔の「登録と同時に購入」の流れも残す） */
async function lineRegister(env, token, form) {
  const key = await requireSession(env, token);
  if (!key.startsWith('line:')) throw new UserError('LINE から開いてください。');
  form = form || {};
  if (await findCustomer(env, key)) throw new UserError('すでにご登録があります。マイページから注文してください。');
  const name = cleanName(form.name);
  if (form.registerOnly) {
    if (!form.agreed) throw new UserError('「ご利用にあたって」をお読みいただき、「同意する」にチェックを入れてください。');
    const now = nowStr();
    const r = await env.DB.batch([
      env.DB.prepare(BUMP),
      env.DB.prepare(`INSERT OR IGNORE INTO customers (key, name, birth_hash, registered_at, agreed_at, rev) VALUES (?, ?, '', ?, ?, ${REV})`).bind(key, name, now, now)
    ]);
    if (!r[1].meta.changes) throw new UserError('すでにご登録があります。マイページから注文してください。');
    return { registered: true, name };
  }
  const menu = await readMenu(env);
  const bottleName = resolveBottleName(menu, form.bottle);
  const ml = checkGo(await maxBuyMl(env), form.go);
  const drink = checkDrink(form.drink, ml);
  const now = nowStr();
  const receipt = await addBottle(env, key, name, bottleName, ml, drink, now, menu, [
    env.DB.prepare(`INSERT OR IGNORE INTO customers (key, name, birth_hash, registered_at, agreed_at, rev) VALUES (?, ?, '', ?, ?, ${REV})`).bind(key, name, now, form.agreed ? now : '')
  ]);
  receipt.view = receiptLines(receipt);
  return { receipt };
}

/** キープ中のボトルから 100/200/300ml を注文（残りが100ml未満のときは残り全部） */
async function orderFromKeep(env, token, bottleId, goIn) {
  const key = await requireSession(env, token);
  const ml = Math.floor(Number(goIn));
  if (!(ml >= 1)) throw new UserError('量を選んでください。');
  const b = await env.DB.prepare(`SELECT * FROM bottles WHERE id = ? AND key = ?`).bind(String(bottleId), key).first();
  if (!b) throw new UserError('ボトルが見つかりません。');
  const remain = Number(b.remain);
  if (ml > remain) throw new UserError('残りが ' + remain + 'ml のため、' + ml + 'ml はご注文できません。');
  const allLeft = remain < ML_STEP && ml === remain;
  if (ORDER_ML.indexOf(ml) < 0 && !allLeft) throw new UserError('ご注文は ' + ORDER_ML.join('ml・') + 'ml から選んでください（残りが100ml未満のときは残り全部）。');
  const now = nowStr();
  const left = remain - ml;
  const code = newCheckCode();
  const db = env.DB;
  // 残りが読んだときのままなら引く（同時に2回押されても二重に引かない）。引けたときだけ履歴を書く
  const r = await db.batch([
    db.prepare(BUMP),
    db.prepare(`UPDATE bottles SET remain = ?, last_used = ?, rev = ${REV} WHERE id = ? AND key = ? AND remain = ?`).bind(left, now, b.id, key, remain),
    db.prepare(`INSERT INTO history (no, date, key, name, type, bottle_id, bottle_name, ml, price, remain, served, code, rev)
      SELECT n, ?, ?, ?, 'キープから注文', ?, ?, ?, 0, ?, '', ?, ${REV} FROM (SELECT COALESCE(MAX(no), 0) + 1 AS n FROM history) WHERE changes() = 1 RETURNING no`)
      .bind(now, key, b.name, b.id, b.bottle_name, ml, left, code)
  ]);
  if (!r[1].meta.changes) throw new UserError('ほかの画面で注文が入ったようです。マイページを開き直してから、もう一度お試しください。');
  const receipt = { no: r[2].results[0].no, code, date: now, type: 'キープから注文', bottleName: b.bottle_name, go: ml, drink: ml, price: 0, remain: left, name: b.name };
  receipt.view = receiptLines(receipt);
  return receipt;
}

/** 常連のお客様が追加で購入（100mlずつ） */
async function buyBottle(env, token, form) {
  const key = await requireSession(env, token);
  form = form || {};
  const c = await findCustomer(env, key);
  if (!c) throw new UserError('ご登録が見つかりません。トーク画面のメニューから開き直してください。');
  const menu = await readMenu(env);
  const bottleName = resolveBottleName(menu, form.bottle);
  const ml = checkGo(await maxBuyMl(env), form.go);
  const drink = checkDrink(form.drink, ml);
  const receipt = await addBottle(env, key, c.name, bottleName, ml, drink, nowStr(), menu, []);
  receipt.view = receiptLines(receipt);
  return receipt;
}

/** 購入した分をキープに入れ、今回お持ちする分も同時に記録。同じ銘柄をもう持っていれば、その1本に足す（Code.gs と同じ決め方） */
async function addBottle(env, key, name, bottleName, ml, drink, now, menu, before) {
  const db = env.DB;
  const price = priceFor(menu, bottleName, ml);
  const rows = (await db.prepare(`SELECT * FROM bottles WHERE key = ? AND bottle_name = ? ORDER BY pos`).bind(key, bottleName).all()).results;
  let row = null;
  for (const r of rows) { if (Number(r.remain) > 0) { row = r; break; } row = r; }
  const code = newCheckCode();
  const stmts = [db.prepare(BUMP)].concat(before);
  let id, prev = 0, keep, guard;
  if (row) {
    id = row.id; prev = Number(row.remain) || 0; keep = prev + ml;
    guard = stmts.length;
    stmts.push(db.prepare(`UPDATE bottles SET total = total + ?, remain = ?, last_used = ?, rev = ${REV} WHERE id = ? AND remain = ?`).bind(ml, keep - drink, now, id, prev));
  } else {
    id = 'B' + crypto.randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();
    keep = ml;
    guard = stmts.length;
    stmts.push(db.prepare(`INSERT INTO bottles (id, key, name, bottle_name, total, remain, purchased, last_used, pos, rev)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(MAX(pos), 0) + 1, ${REV} FROM bottles`).bind(id, key, name, bottleName, ml, ml - drink, now, now));
  }
  const remain = keep - drink;
  const hist = `INSERT INTO history (no, date, key, name, type, bottle_id, bottle_name, ml, price, remain, served, code, rev)
    SELECT n, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ${REV} FROM (SELECT COALESCE(MAX(no), 0) + 1 AS n FROM history) WHERE changes() = 1 RETURNING no`;
  const buyAt = stmts.length;
  stmts.push(db.prepare(hist).bind(now, key, name, 'ボトル購入', id, bottleName, ml, price, keep, code));
  if (drink) stmts.push(db.prepare(hist).bind(now, key, name, 'キープから注文', id, bottleName, drink, 0, remain, code));
  const r = await db.batch(stmts);
  if (!r[guard].meta.changes) throw new UserError('ほかの画面で注文が入ったようです。マイページを開き直してから、もう一度お試しください。');
  return { no: r[buyAt].results[0].no, drinkNo: drink ? r[buyAt + 1].results[0].no : null, code, date: now, type: 'ボトル購入',
    bottleName, go: ml, drink, price, remain, name, before: row ? prev : null };
}

// ---------- 小さな決まりごと（Code.gs と同じ） ----------

function checkDrink(drinkIn, ml) {
  const d = Math.floor(Number(drinkIn) || 0);
  if (d < 0 || d > ml) throw new UserError('今回お持ちする量は、購入した量までで選んでください。');
  if (d % ML_STEP !== 0) throw new UserError('今回お持ちする量は100mlずつで選んでください。');
  return d;
}

function checkGo(max, mlIn) {
  const ml = Math.floor(Number(mlIn));
  if (!(ml >= ML_STEP && ml <= max && ml % ML_STEP === 0)) throw new UserError('購入する量は100〜' + max + 'mlの間で、100mlずつ選んでください。');
  return ml;
}

function resolveBottleName(menu, bottle) {
  const b = String(bottle || '').trim();
  if (!b) throw new UserError('ボトルを選んでください。');
  if (!menu.some((m) => m.name === b)) throw new UserError('メニューにないボトルです。');
  return b;
}

function priceFor(menu, bottleName, ml) {
  const item = menu.find((m) => m.name === bottleName) || menu.find((m) => m.name === 'その他') || menu[0];
  return Math.round(ml / ML_STEP * (item ? item.unitPrice : 0));
}

function cups(ml) { return Math.round(Number(ml) * CUPS_PER_100 / 100); }
function mlCups(ml) { return ml + 'ml（水割り約' + cups(ml) + '杯分）'; }

function receiptLines(r) {
  const yen = (n) => '¥' + Number(n).toLocaleString('ja-JP');
  const lines = [];
  if (r.type === 'ボトル購入') lines.push('購入　' + mlCups(r.go) + '　' + yen(r.price));
  if (r.type === 'ボトル購入' && r.before != null) lines.push('キープの残り ' + r.before + 'ml に足しました');
  lines.push(r.drink ? '今回お持ちする分　' + r.drink + 'ml' : '今回はキープのみ');
  return { no: r.drinkNo ? r.no + '・' + r.drinkNo : String(r.no), code: String(r.code), head: r.bottleName + '　' + (r.drink ? '今回 ' + r.drink + 'ml' : 'キープのみ'), lines };
}

function newCheckCode() {
  const a = new Uint32Array(1); crypto.getRandomValues(a);
  return String(1000 + (a[0] % 9000));
}

function cleanName(v) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!s) throw new UserError('お名前またはニックネームを入力してください。');
  if (s.length > NAME_MAX) throw new UserError('お名前・ニックネームは' + NAME_MAX + '文字までで入力してください。');
  return s;
}

function nowStr() {
  const d = new Date(Date.now() + 9 * 3600 * 1000); // 日本時間
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '/' + p(d.getUTCMonth() + 1) + '/' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
}

// ---------- 読み出し ----------

async function readMenu(env) {
  return menuRows((await env.DB.prepare(`SELECT name, unit_price FROM menu ORDER BY pos`).all()).results);
}
function menuRows(rows) {
  return rows.filter((r) => String(r.name).trim()).map((r) => ({ name: String(r.name).trim(), unitPrice: Number(r.unit_price) || 0 }));
}
async function readSettings(env) {
  return settingsObj((await env.DB.prepare(`SELECT k, v FROM settings ORDER BY pos`).all()).results);
}
function settingsObj(rows) {
  const set = {};
  rows.forEach((r) => { if (!(r.k in set)) set[r.k] = r.v; });
  return set;
}
async function maxBuyMl(env) {
  const v = Number((await readSettings(env))[MAX_KEY]);
  return v >= ML_STEP ? Math.floor(v / ML_STEP) * ML_STEP : DEFAULT_MAX_ML;
}
async function findCustomer(env, key) {
  return env.DB.prepare(`SELECT key, name FROM customers WHERE key = ?`).bind(key).first();
}

function bottleObj(r) {
  return { id: String(r.id), email: String(r.key), name: String(r.name), bottleName: String(r.bottle_name),
    total: Number(r.total), remain: Number(r.remain), purchased: String(r.purchased), lastUsed: String(r.last_used) };
}
function sortBottles(list) {
  return list.sort((a, b) => (b.remain > 0) - (a.remain > 0) || (a.purchased < b.purchased ? 1 : -1));
}
function historyObj(r) {
  return { no: Number(r.no), date: String(r.date), email: String(r.key), name: String(r.name), type: String(r.type),
    bottleId: String(r.bottle_id), bottleName: String(r.bottle_name), go: Number(r.ml), price: Number(r.price),
    remain: Number(r.remain), served: String(r.served) === '済', code: String(r.code || '') };
}

// ---------- LINE の本人確認とログインの合図 ----------

let jwks = null, jwksAt = 0;
const verified = new Map(); // 同じ ID トークンの確認結果（この処理系が動いている間だけ）

/** LIFF の ID トークンを確かめる。ES256 なら LINE の公開鍵でその場で確かめ、それ以外は LINE に問い合わせる */
async function lineVerify(env, idToken) {
  const t = String(idToken || '');
  const fail = () => new UserError('LINE の本人確認ができませんでした。トーク画面のメニューから開き直してください。');
  if (!t) throw fail();
  const hit = verified.get(t);
  if (hit && hit.exp * 1000 > Date.now()) return hit.who;
  const channelId = String(env.LINE_LOGIN_CHANNEL_ID || '');
  let info = null;
  try { info = await verifyEs256(t, channelId); } catch (e) { info = null; }
  if (!info) {
    let res, j = {};
    try {
      res = await fetch('https://api.line.me/oauth2/v2.1/verify', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ id_token: t, client_id: channelId })
      });
      j = await res.json().catch(() => ({}));
    } catch (e) { throw fail(); }
    if (res.status !== 200 || !j.sub) throw fail();
    info = j;
  }
  const who = { sub: String(info.sub), name: String(info.name || '') };
  if (verified.size > 500) verified.clear();
  verified.set(t, { who, exp: Number(info.exp) || 0 });
  return who;
}

async function verifyEs256(token, channelId) {
  const [h, p, s] = token.split('.');
  if (!s) return null;
  const head = JSON.parse(b64urlText(h));
  if (head.alg !== 'ES256' || !head.kid) return null;
  const payload = JSON.parse(b64urlText(p));
  if (payload.iss !== 'https://access.line.me' || String(payload.aud) !== channelId) return null;
  if (!(Number(payload.exp) * 1000 > Date.now())) return null;
  if (!jwks || Date.now() - jwksAt > 6 * 3600 * 1000) {
    const res = await fetch('https://api.line.me/oauth2/v2.1/certs', { cf: { cacheTtl: 3600 } });
    jwks = (await res.json()).keys || []; jwksAt = Date.now();
  }
  const jwk = jwks.find((k) => k.kid === head.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, b64urlBytes(s), new TextEncoder().encode(h + '.' + p));
  return ok ? payload : null;
}

/** ログインの合図：「LINEの番号・期限」に署名したもの（保存しないので速い。6時間で切れる） */
async function newSession(env, key) {
  const body = b64urlFromText(JSON.stringify({ k: key, e: Math.floor(Date.now() / 1000) + SESSION_SECONDS }));
  return body + '.' + await hmac(await sessionSecret(env), body);
}
async function requireSession(env, token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig || !safeEqual(sig, await hmac(await sessionSecret(env), body))) throw new Error('SESSION_EXPIRED');
  let o; try { o = JSON.parse(b64urlText(body)); } catch (e) { throw new Error('SESSION_EXPIRED'); }
  if (!o || !o.k || !(o.e * 1000 > Date.now())) throw new Error('SESSION_EXPIRED');
  return String(o.k);
}
async function sessionSecret(env) {
  if (!env.SYNC_KEY) throw new Error('SYNC_KEY が設定されていません');
  return 'session:' + env.SYNC_KEY;
}

// ---------- LINE の自動返信（Webhook） ----------

async function handleWebhook(env, raw, signature) {
  if (!env.LINE_CHANNEL_SECRET || !safeEqual(signature, await hmacStd(env.LINE_CHANNEL_SECRET, raw))) return text('', 401);
  let body; try { body = JSON.parse(raw || '{}'); } catch (e) { return text('ok'); }
  for (const ev of body.events || []) {
    try {
      if (ev.type !== 'message' || !ev.message || ev.message.type !== 'text' || !ev.replyToken || !ev.source || !ev.source.userId) continue;
      const t = String(ev.message.text);
      const asked = LINE_ASK_WORDS.some((w) => t.indexOf(w) >= 0);
      const ordered = t.indexOf(LINE_ORDER_TAG) === 0;
      if (!asked && !ordered) continue; // それ以外の発言はスタッフが LINE 公式アカウントのチャットで対応
      const key = 'line:' + ev.source.userId;
      const c = await findCustomer(env, key);
      const reply = !c
        ? 'トクトクボトルキープのご登録がまだのようです。メニューの「注文・マイページ」からご登録ください。'
        : (ordered ? (await lastOrderText(env, key)) + '\n\n' : '') + await keepSummaryText(env, key, c.name);
      await fetch('https://api.line.me/v2/bot/message/reply', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.LINE_CHANNEL_ACCESS_TOKEN },
        body: JSON.stringify({ replyToken: ev.replyToken, messages: [{ type: 'text', text: reply.slice(0, 4900) }] })
      });
    } catch (e) { console.error(e && e.stack ? e.stack : String(e)); }
  }
  return text('ok');
}

async function myHistory(env, key, limit) {
  return (await env.DB.prepare(`SELECT * FROM history WHERE key = ? ORDER BY no DESC LIMIT ?`).bind(key, limit).all()).results.map(historyObj);
}

/** 直近の注文を台帳から読んで返信文にする（発言の文面は自由に書けるので、確認番号などは必ず台帳の値） */
async function lastOrderText(env, key) {
  const mine = await myHistory(env, key, 20);
  if (!mine.length) return '';
  const code = mine[0].code;
  const rows = mine.filter((h) => h.code === code && h.date === mine[0].date).reverse();
  const nos = rows.map((h) => h.no).join('・');
  const drink = rows.filter((h) => h.type === 'キープから注文')[0];
  const buy = rows.filter((h) => h.type === 'ボトル購入')[0];
  const last = rows[rows.length - 1];
  return ['ご注文を承りました。この返信をスタッフにお見せください。',
    '確認番号 ' + code + '（伝票No.' + nos + '）',
    last.bottleName + '　' + (drink ? '今回 ' + drink.go + 'ml' : 'キープのみ'),
    buy ? '購入 ' + buy.go + 'ml ¥' + buy.price.toLocaleString('ja-JP') : '',
    '残り ' + mlCups(last.remain) + '　' + last.date].filter(String).join('\n');
}

async function keepSummaryText(env, key, name) {
  const bottles = sortBottles((await env.DB.prepare(`SELECT * FROM bottles WHERE key = ? ORDER BY pos`).bind(key).all()).results.map(bottleObj)).filter((b) => b.remain > 0);
  const history = await myHistory(env, key, 5);
  return [name + ' 様のキープ中のボトル']
    .concat(bottles.length ? bottles.map((b) => '・' + b.bottleName + '　残り ' + mlCups(b.remain)) : ['・ありません'])
    .concat(['', '最近のご利用（新しい順）'])
    .concat(history.map((h) => '・' + h.date.slice(5) + ' ' + h.bottleName + ' ' + (h.type === 'ボトル購入' ? h.go + 'ml購入' : h.go + 'ml') + '（確認番号 ' + h.code + '）'))
    .join('\n');
}

// ---------- Apps Script との同期 ----------

async function checkSyncKey(env, body) {
  return !!env.SYNC_KEY && safeEqual(String(body.key || ''), String(env.SYNC_KEY));
}

/**
 * Apps Script から5分ごとに呼ばれる。
 * 受け取る：{ key, since, menu: [[ボトル名, 100mlの価格], ...], settings: [[項目, 値], ...] }（シートが正）
 * 返す：{ rev, customers, bottles, history } … since より後に書いた行だけ（シートの列の並びのまま）
 */
async function handleSync(env, raw) {
  let body; try { body = JSON.parse(raw || '{}'); } catch (e) { return json({ error: 'bad' }, 400); }
  if (!(await checkSyncKey(env, body))) return json({ error: 'forbidden' }, 403);
  const db = env.DB;
  if (Array.isArray(body.menu) && body.menu.length) await db.batch(replaceMenuSettings(db, body.menu, body.settings));
  else if (Array.isArray(body.settings) && body.settings.length) await db.batch(replaceMenuSettings(db, null, body.settings));
  const since = Number(body.since) || 0;
  const res = await db.batch([
    db.prepare(`SELECT v FROM meta WHERE k = 'rev'`),
    db.prepare(`SELECT * FROM customers WHERE rev > ? ORDER BY rev, registered_at`).bind(since),
    db.prepare(`SELECT * FROM bottles WHERE rev > ? ORDER BY pos`).bind(since),
    db.prepare(`SELECT * FROM history WHERE rev > ? ORDER BY no`).bind(since)
  ]);
  return json({ rev: res[0].results[0].v, ...sheetRows(res[1].results, res[2].results, res[3].results) });
}

function replaceMenuSettings(db, menu, settings) {
  const s = [];
  if (menu) {
    s.push(db.prepare(`DELETE FROM menu`));
    menu.forEach((r, i) => { if (String(r[0] || '').trim()) s.push(db.prepare(`INSERT INTO menu (pos, name, unit_price) VALUES (?, ?, ?)`).bind(i + 1, String(r[0]).trim(), Number(r[1]) || 0)); });
  }
  if (Array.isArray(settings) && settings.length) {
    s.push(db.prepare(`DELETE FROM settings`));
    settings.forEach((r, i) => { if (String(r[0] || '').trim()) s.push(db.prepare(`INSERT INTO settings (pos, k, v) VALUES (?, ?, ?)`).bind(i + 1, String(r[0]), String(r[1] == null ? '' : r[1]))); });
  }
  return s;
}

/** シートの列の並び（Code.gs の HEADERS と同じ）に直す */
function sheetRows(customers, bottles, history) {
  return {
    customers: customers.map((r) => [r.key, r.name, r.birth_hash, r.registered_at, r.agreed_at]),
    bottles: bottles.map((r) => [r.id, r.key, r.name, r.bottle_name, r.total, r.remain, r.purchased, r.last_used]),
    history: history.map((r) => [r.no, r.date, r.key, r.name, r.type, r.bottle_id, r.bottle_name, r.ml, r.price, r.remain, r.served, r.code])
  };
}

/**
 * 移行のとき1回だけ：シートの台帳をまるごと受け取り、Cloudflare 側の中身を入れ替える。
 * 受け取る：{ key, customers, bottles, history, menu, settings }（シートの列の並びのまま。見出し行は除く）
 */
async function handleImport(env, raw) {
  let body; try { body = JSON.parse(raw || '{}'); } catch (e) { return json({ error: 'bad' }, 400); }
  if (!(await checkSyncKey(env, body))) return json({ error: 'forbidden' }, 403);
  const db = env.DB;
  const s = [db.prepare(`DELETE FROM customers`), db.prepare(`DELETE FROM bottles`), db.prepare(`DELETE FROM history`), db.prepare(BUMP)];
  const str = (v) => String(v == null ? '' : v);
  const seen = new Set();
  (body.customers || []).forEach((r) => {
    const k = str(r[0]); if (!k || seen.has(k)) return; seen.add(k);
    s.push(db.prepare(`INSERT INTO customers (key, name, birth_hash, registered_at, agreed_at, rev) VALUES (?, ?, ?, ?, ?, ${REV})`).bind(k, str(r[1]), str(r[2]), str(r[3]), str(r[4])));
  });
  (body.bottles || []).forEach((r, i) => {
    if (!str(r[0])) return;
    s.push(db.prepare(`INSERT OR REPLACE INTO bottles (id, key, name, bottle_name, total, remain, purchased, last_used, pos, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${REV})`)
      .bind(str(r[0]), str(r[1]), str(r[2]), str(r[3]), Number(r[4]) || 0, Number(r[5]) || 0, str(r[6]), str(r[7]), i + 1));
  });
  (body.history || []).forEach((r) => {
    const no = Number(r[0]); if (!no) return;
    s.push(db.prepare(`INSERT OR REPLACE INTO history (no, date, key, name, type, bottle_id, bottle_name, ml, price, remain, served, code, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${REV})`)
      .bind(no, str(r[1]), str(r[2]), str(r[3]), str(r[4]), str(r[5]), str(r[6]), Number(r[7]) || 0, Number(r[8]) || 0, Number(r[9]) || 0, str(r[10]), str(r[11])));
  });
  s.push(...replaceMenuSettings(db, body.menu || null, body.settings || null));
  await db.batch(s);
  const rev = await db.prepare(`SELECT v FROM meta WHERE k = 'rev'`).first('v');
  const n = await db.batch([db.prepare(`SELECT COUNT(*) c FROM customers`), db.prepare(`SELECT COUNT(*) c FROM bottles`), db.prepare(`SELECT COUNT(*) c FROM history`)]);
  return json({ ok: true, rev, customers: n[0].results[0].c, bottles: n[1].results[0].c, history: n[2].results[0].c });
}

/** 本番開始のとき：テストの記録（顧客・ボトル・履歴）を全部消す。メニュー・設定は残す */
async function handleReset(env, raw) {
  let body; try { body = JSON.parse(raw || '{}'); } catch (e) { return json({ error: 'bad' }, 400); }
  if (!(await checkSyncKey(env, body))) return json({ error: 'forbidden' }, 403);
  if (body.confirm !== '顧客・ボトル・履歴を全部消す') return json({ error: 'confirm' }, 400);
  const db = env.DB;
  const n = await db.batch([db.prepare(`SELECT COUNT(*) c FROM customers`), db.prepare(`SELECT COUNT(*) c FROM bottles`), db.prepare(`SELECT COUNT(*) c FROM history`)]);
  await db.batch([db.prepare(`DELETE FROM customers`), db.prepare(`DELETE FROM bottles`), db.prepare(`DELETE FROM history`), db.prepare(BUMP)]);
  const rev = await db.prepare(`SELECT v FROM meta WHERE k = 'rev'`).first('v');
  return json({ ok: true, rev, customers: n[0].results[0].c, bottles: n[1].results[0].c, history: n[2].results[0].c });
}

// ---------- 道具 ----------

function cors() {
  return { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
}
function json(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors() } });
}
function text(s, status) {
  return new Response(s, { status: status || 200, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...cors() } });
}
function b64urlBytes(s) {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
function b64urlText(s) { return new TextDecoder().decode(b64urlBytes(s)); }
function b64urlFromBytes(bytes) {
  let s = ''; new Uint8Array(bytes).forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlFromText(t) { return b64urlFromBytes(new TextEncoder().encode(t)); }
async function hmacRaw(secret, data) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, new TextEncoder().encode(data));
}
async function hmac(secret, data) { return b64urlFromBytes(await hmacRaw(secret, data)); }
async function hmacStd(secret, data) { // LINE の署名は普通の base64
  let s = ''; new Uint8Array(await hmacRaw(secret, data)).forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s);
}
function safeEqual(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// ---------- 速さくらべの画面（GET /speed） ----------

const GAS_URL = 'https://script.google.com/macros/s/AKfycbwRTgz0v8NdXmW5MgcCprLADhFH_sM7xIUaiwVkicxELkQt_rwvjvqbUFwz4dnSeWmkew/exec';

function speedPage() {
  const html = `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>LINEボトル 速さくらべ</title><style>body{font-family:sans-serif;margin:16px;line-height:1.6}button{font-size:18px;padding:10px 20px}
table{border-collapse:collapse;margin-top:12px}td,th{border:1px solid #ccc;padding:4px 10px;text-align:right}th{background:#f4f4f4}.big{font-size:20px;font-weight:bold}</style></head><body>
<h2>LINEボトル 速さくらべ</h2>
<p>今の Apps Script と Cloudflare に、同じ「メニューの読み込み」を交互に5回ずつ送って、返ってくるまでの時間を測ります。台帳には何も書きません。</p>
<button id="go">測る</button><div id="out"></div>
<script>
const GAS=${JSON.stringify(GAS_URL)}, CF=location.origin+'/';
async function one(url){const t=performance.now();const r=await fetch(url,{method:'POST',headers:{'Content-Type':'text/plain;charset=utf-8'},body:JSON.stringify({fn:'getMenu',args:[]})});const j=await r.json();if(!j.ok)throw new Error(j.error||'error');return Math.round(performance.now()-t);}
const med=a=>{const s=a.slice().sort((x,y)=>x-y);return s[Math.floor(s.length/2)];};
document.getElementById('go').onclick=async()=>{const out=document.getElementById('out');const g=[],c=[];out.innerHTML='測っています…';
for(let i=0;i<5;i++){try{g.push(await one(GAS));}catch(e){g.push(NaN);}try{c.push(await one(CF));}catch(e){c.push(NaN);}
out.innerHTML='<table><tr><th>回</th><th>Apps Script</th><th>Cloudflare</th></tr>'+g.map((v,k)=>'<tr><td>'+(k+1)+'</td><td>'+v+' ms</td><td>'+(c[k]??'')+' ms</td></tr>').join('')+'</table>';}
out.innerHTML+='<p class="big">まん中の値：Apps Script '+med(g)+' ms ／ Cloudflare '+med(c)+' ms</p><p>1回目はしばらく使っていないと遅く出ます（どちらも）。</p>';};
</script></body></html>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
