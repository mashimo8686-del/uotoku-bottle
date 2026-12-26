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
Cloudflare：Workers の `uotoku-bottle-api` →「設定」（Settings）→「変数とシークレット」（Variables and Secrets）→「追加」（Add）。パソコンが楽です。
| 名前 | 種類 | 値の場所 |
|---|---|---|
| LINE_LOGIN_CHANNEL_ID | Text | Apps Script のスクリプト プロパティの同じ名前の値 |
| LINE_CHANNEL_ACCESS_TOKEN | Secret | Apps Script のスクリプト プロパティの同じ名前の値 |
| LINE_CHANNEL_SECRET | Secret | LINE Developers → Messaging API のチャネル →「チャネル基本設定」のチャネルシークレット |
| SYNC_KEY | Secret | 下の Apps Script の手順で作る値 |

Apps Script（「うお徳名古屋」アカウント）：
1. 左の「＋」→ スクリプト → 名前を `LINEボトル同期` にして、`apps-script/LINEボトル同期.gs` を丸ごと貼って保存。
2. 上の関数で `cfMakeKey` を選んで「実行」（初めてのときは許可の画面が出るので、うお徳名古屋のアカウントで許可）→ プロジェクトの設定 → スクリプト プロパティに SYNC_KEY ができるので、その値を Cloudflare の SYNC_KEY に入れる。
3. スクリプト プロパティに `CF_URL` を足し、`https://uotoku-bottle-api.mashimo8686.workers.dev` を入れる。
4. `cfCheck` を実行 →「同期の確認OK」と出ればつながっています。
※ ここではまだデプロイ（新しいバージョン）は要りません。トリガーも入れません。
※ 値はチャットに送らないでください。

## 5. 本番に切り替える（「反映して」のあと、お店が閉まっている時間に）
作業ブランチの公開ページは、もう Cloudflare に向けてあります（cfOn: true）。
1. Apps Script で `cfImportAll` を実行（今の台帳を Cloudflare にまるごと送る）。
2. 「反映して」→ 公開ページ（main）に出す（Claude）。
3. LINE Developers の LIFF のエンドポイント末尾を `?v=10` に上げる。
4. LINE Developers → Messaging API 設定 → Webhook URL を `https://uotoku-bottle-api.mashimo8686.workers.dev/webhook` に替えて「更新」→「検証」で成功を確かめる。
5. Apps Script で `cfSetupTrigger` を実行（5分ごとのシートへの写しが始まる）。
6. マッシーさんの LINE で開いて、マイページ・注文・トークの返信を確かめる。

## 戻し方
1. Apps Script で `cfSync` を実行（Cloudflare の最新をシートに写す）→ `cfStopTrigger`。
2. 公開ページ（main）を切り替え前の 41c3ad8 に戻す（Claude）。Webhook URL を Apps Script の URL に戻す。LIFF の末尾を1つ上げる。
3. Apps Script は今のまま残しているので、そのまま動きます。
