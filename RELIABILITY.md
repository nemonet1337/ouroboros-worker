# 修復ジョブの運用

## 導入と障害復旧

1. 既存 DB をバックアップし、マイグレーションは一度に一プロセスで適用します。Node は起動時に SQL ファイルを順に検出し、各ファイルと適用履歴を同じバッチで確定します。D1 では Worker 更新前に Wrangler 側で 0015 までの適用を確認します。空の D1 ではアプリを初期化できません。D1 に Node 用の移行処理を重ねないでください。
2. Node は起動直後と以後毎時、Workers はイベントの予定時刻で照合します。設定は UTC の HH:MM、曜日は日曜 0 から土曜 6 です。従来どおり時単位のため 03:45 も 03 時台に実行されます。停止していた過去の時間枠全体は補完しません。
3. 全体設定は一つです。定期実行 ID は `schedule-<UTC epoch hour>` で、対象を変更しても同じ時間枠は一度です。未配送の pending と、配送開始から 2 分経過した sending は次の tick で再取得します。既存の実行 ID と対象リポジトリを保持します。
4. Node の `event_delivery` は検査、修復、コード生成の配送に共用します。2 秒ごとに確認し、120 秒のリースを 40 秒ごとに延長します。処理はプロセスごとに直列です。配送の試行上限は初回込み 3 回、通信障害は 1 秒、429 は 30 秒から倍増します。認証、権限、利用枠不足は再試行しません。Workers は Queues の個別 ack / retry と既存の DLQ を使います。
5. 配送の完了と修復成功は別です。配送終了時に本文を消し、ID・状態・試行回数などを 7 日後の tick で削除します。保留中は指示文を含む場合があるため DB とバックアップのアクセスを制限してください。業務結果は従来の各ジョブの状態と履歴で確認します。修復の詳細閲覧、修復開始、キャンセルは所有者または管理者が行います。定期実行は管理者が扱います。
6. 失敗時はレスポンスの requestId をログと照合します。認証、権限、利用枠のエラーは設定を確認してください。修復書き込み中の中断は自動で再公開しません。ブランチ、PR、Issue を突き合わせてから再解析します。キャンセル時に送信済みの API リクエストは取り消せません。

## 修復の確認

- 解析からシミュレーションまで実行する場合は認証済みの `POST /api/v1/healing` に `{"dryRun":true,"autoFix":true}` を渡します。解析済みの実行では修復ダイアログのドライラン、または `POST /api/v1/healing/{runId}/fix` に `{"dryRun":true}` を使用します。AI 料金は発生し得ます。通常のトークン更新・認証とローカル履歴の保存は行います。
- 修復は解析時の SHA を照合し、変更前後の各ファイルを 256 KiB、1 パッチセットを 10 ファイルに制限します。既存テスト、認証、CI、依存関係などの保護対象では正当な変更も拒否することがあります。コードモードでは新規ファイルも扱います。古いセッションで生成時の SHA がない場合は再生成してください。
- JSON 構文や括弧、変更内容の静的検査を行います。任意のコード、ビルド、テストはホストで実行しません。GitHub は Draft、GitLab は Draft プレフィックスで作成します。CI 未実行、失敗、タイムアウト時は Draft を維持し、対象 SHA の必須 CI 成功を人が確認してからレビュー可能にします。自動昇格や自動マージはありません。
- `healing_runs.summary.audit` にモデル、プロンプト版、SHA、対象パスと元内容・変更の SHA-256、検証、修復試行、所要時間を保存します。差分はメモリ内で生成します。監査項目に本文やプロンプトを複製しません。既存の検査結果やコードセッションにはスニペットやパッチが含まれます。履歴は既存 DB と同じ保持方針で、自動期限はありません。

## OAuth 鍵の移行

- 稼働中の全プロセスで更新を揃えます。旧バイナリは v2 を読めないため混在を避けます。旧鍵は秘密管理領域に退避し、処理中の更新が終わってから切り替えます。
- `OAUTH_ENCRYPTION_KEY` は 32 バイトの Base64、`OAUTH_KEY_ID` は再利用しない英数字・ハイフン・アンダースコア 1〜48 文字です。未指定時は `default` です。旧鍵は秘密の `OAUTH_PREVIOUS_KEYS` に ID をキー、Base64 を値とする JSON オブジェクトで指定します。例は `{"default":"<以前の鍵>"}` です。
- 新規保存は AES-256-GCM、ランダムな 96 ビット IV、追加認証データに形式・鍵 ID・プロバイダーを使います。従来の IV と暗号文の 2 部形式にも対応します。接続の使用時にバージョンと更新権を照合して再暗号化します。各接続の `RepositoryOAuth.status().rotationPending` が false になり、新鍵での読み出しを確認してから旧鍵を外します。
- 読み出しに失敗した場合は旧鍵と ID の対応を復元して再試行します。旧鍵に戻す場合も v2 対応版で新鍵を previous に残します。鍵や暗号文のログ出力、接続解除による復旧は避けます。

## GitHub App を利用する場合

既存の App を対象の 1 リポジトリだけにインストールし、Contents、Pull requests、Issues に読み書き権限を設定します。Issues はエスカレーションと修復キャッシュに使います。Workflows や管理権限は要求しません。

- `GITHUB_APP_ID`、`GITHUB_APP_INSTALLATION_ID`、`GITHUB_APP_REPOSITORY=owner/repo` を設定します。
- `GITHUB_APP_PRIVATE_KEY` は PKCS#8 秘密鍵の PEM または DER の Base64 です。改行を扱いにくい場合は後者を使用します。Node の秘密環境変数または Worker secret で渡します。設定ファイルに実値をコミットしないでください。
- 管理者が対象選択で GitHub App を選び、設定した owner/repo を指定します。Web Crypto で RS256 JWT を生成し、対象リポジトリを指定して取得したトークンの有効期限 1 分前まで再利用します。同時取得の集約は同一クライアント内です。App が無効な場合は PAT に自動切替しません。
- [GitHub の JWT 手順](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app)と[インストールトークン手順](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)を参照してください。

## ローカル検証

```sh
npm ci
npm run typecheck
npm test
TEST_D1=1 TEST_RQLITED=/path/to/rqlited npm test -- contracts.test.ts
npm run build
npx wrangler deploy --dry-run --outdir dist
```

D1 は Wrangler の専用テスト設定で永続化を無効にし、rqlite は指定した実行ファイルを一時ディレクトリとループバックで起動します。共有 DB の URL は渡しません。rqlite の契約テストは外部キーを有効にしており、既存の Compose 設定での強制を保証しません。

## 独立した追加実装

1. CI の自動判定には GitHub Checks と GitLab Pipelines の読み取り権限と必須ジョブの定義が必要です。対象 SHA で照合し、成功、失敗、未実行、期限切れを保存して成功時のみ昇格する構成を別途検証します。
2. 手動ジョブの作成と配送登録の間の停止には、各ジョブの作成と配送要求を同一 DB バッチで保存する方式を検討します。外部書き込みの完全な一回性は保証できません。処理途中の照合には公開操作ごとの状態保存が必要です。
3. 管理者向け外部通知は宛先と送信許可を決定した後、エラー分類と実行 ID に絞って重複を抑制します。現状は画面とログで確認します。
