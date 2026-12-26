# LINEボトル Cloudflare 版：用意の手順（2026-12-25）

お客さんの画面（登録・マイページ・購入・キープから注文）と LINE の自動返信を、Cloudflare（無料枠）で動かすためのものです。
リアルボトル（スタッフ）は Apps Script のままです。本番の切り替えは「反映して」のあとです。

- `src/index.js` … Cloudflare で動くプログラム（データベースの表は初回に自動で作ります）
- `wrangler.toml` … Cloudflare の設定（Database ID を入れる場所あり）
- `apps-script/LINEボトル同期.gs` … Apps Script に足すファイル（シートへの写しと、移行のときの送り出し）

## 1. Cloudflare のアカウント（マッシーさん）
1. https://dash.cloudflare.com/sign-up でメールとパスワードを入れて「Create Account」。メールの確認リンクを押す。
2. カードや支払い方法を聞かれたら、入れずに止めて教えてください。

## 2. データベース（D1）を作る（マッシーさん、2分）
1. 左のメニュー「Storage & Databases」→「D1 SQL Database」→「Create」。
2. 名前は `uotoku-bottle`、場所（Location）は「Asia-Pacific」。
3. できたら、画面の「Database ID」（英数字の長い文字。秘密ではありません）を教えてください。`wrangler.toml` に入れます。

## 3. プログラムを載せる（マッシーさん、5分）
GitHub とつなぐと、こちらが直すたびに自動で載ります（コピペ不要）。
1. 左のメニュー「Workers & Pages」→「アプリケーションを作成」（Create application）→「GitHub」を選ぶ。
2. GitHub の許可画面が出たら、`uotoku-bottle` だけを選んで許可。リポジトリの一覧から `uotoku-bottle` を選ぶ。
3. 設定の画面で：
   - プロジェクト名（Project name）：`uotoku-bottle-api`（この名前ちょうど）
   - ルートディレクトリ（Root directory / Path）：`worker`
   - ブランチ（Git branch）が選べたら：`claude/project-thread-6iwl7e`
4. 「保存してデプロイ」（Save and Deploy）。
5. 作成画面にブランチ欄は無いので、最初のビルドは main で失敗します（12/26 確認）。そのときは：できた Worker の「設定」→「ビルド」で Git ブランチを `claude/project-thread-6iwl7e`、ルートディレクトリを `worker` にして保存 →「デプロイ」画面でもう一度ビルド。
6. できたら `https://uotoku-bottle-api.○○.workers.dev` の URL が出ます。末尾に `/speed` を付けて開くと速さくらべの画面です。

## 4. 値を入れる（マッシーさん、Cloudflare と Apps Script）
Cloudflare：Workers の `uotoku-bottle-api` →「Settings」→「Variables and Secrets」→「Add」。
| 名前 | 種類 | 値の場所 |
|---|---|---|
| LINE_LOGIN_CHANNEL_ID | Text | Apps Script のスクリプト プロパティの同じ名前の値 |
| LINE_CHANNEL_ACCESS_TOKEN | Secret | Apps Script のスクリプト プロパティの同じ名前の値 |
| LINE_CHANNEL_SECRET | Secret | LINE Developers → Messaging API のチャネル →「チャネル基本設定」のチャネルシークレット |
| SYNC_KEY | Secret | 下の Apps Script の手順で作る値 |

Apps Script（「うお徳名古屋」アカウント）：
1. 左の「＋」→ スクリプト → 名前を `LINEボトル同期` にして、`apps-script/LINEボトル同期.gs` を丸ごと貼って保存。
2. 上の関数で `cfMakeKey` を選んで「実行」→ プロジェクトの設定 → スクリプト プロパティに SYNC_KEY ができるので、その値を Cloudflare の SYNC_KEY に入れる。
3. スクリプト プロパティに `CF_URL` を足し、3. の URL を入れる。
4. `cfCheck` を実行 →「同期の確認OK」と出ればつながっています。
5. `cfImportAll` を実行 → 今の台帳の写しが Cloudflare に入ります（試し用。シートは変わりません）。
※ ここではまだデプロイ（新しいバージョン）は要りません。トリガーも入れません。
※ 値はチャットに送らないでください。

## 5. 試す（「反映して」のあと）
- 公開ページに Cloudflare の URL を入れ、`cfOn: false` のまま出します。普段のお客さんは今までどおり Apps Script。
- マッシーさんの LINE で `https://liff.line.me/2013144675-FaaTxe3R?cf=1` を開いた時だけ Cloudflare を使います（`?cf=0` で戻る）。
- 試しの注文は Cloudflare の中だけに入り、シートには写りません。

## 6. 本番に切り替える（「反映して」のあと、お店が閉まっている時間に）
1. Apps Script で `cfImportAll` をもう一度実行（試しの記録を消して、今の台帳を入れ直す）。
2. 公開ページを `cfOn: true` にして出す（LIFF のエンドポイント末尾を次の版に）。
3. LINE Developers → Messaging API → Webhook URL を `https://uotoku-bottle-api.○○.workers.dev/webhook` に替えて「検証」。
4. Apps Script で `cfSetupTrigger` を実行（5分ごとの写しが始まる）。

## 戻し方
1. Apps Script で `cfSync` を実行（Cloudflare の最新をシートに写す）→ `cfStopTrigger`。
2. 公開ページを `cfOn: false` に戻す。Webhook URL を Apps Script の URL に戻す。
3. Apps Script は今のまま残しているので、そのまま動きます。
