# provenix — 採用課題試験管理システム

候補者がメールアドレス + ワンタイムパスコードでログインして採用課題に回答し、採点者が採点するシステム（AWS サーバーレス）。

- 設計書: [docs/design.md](docs/design.md)
- 運用手順書: [docs/runbook.md](docs/runbook.md)（日々の運用・アラーム対応・prod の構築）

## 構成

| パッケージ           | 内容                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------- |
| `packages/core`      | ドメインロジック（ユーザー登録など）。API と管理 CLI で共有                                             |
| `packages/shared`    | API の型・課題定義の型。API と SPA で共有（zod スキーマは `@provenix/shared/schemas` でサーバー側のみ） |
| `exams/`             | 課題定義のサンプルと初期投入用。`exam:publish` で投入（画面でも作成可）                                 |
| `packages/api`       | API（Lambda + Hono）。CloudFront の `/api/*` から API Gateway 経由で呼ばれる                            |
| `packages/infra`     | AWS CDK（Cognito / DynamoDB / API Gateway + Lambda / S3 + CloudFront）                                  |
| `packages/web`       | React + Vite SPA（候補者・採点者・管理者の画面）                                                        |
| `packages/admin-cli` | 管理者用 CLI                                                                                            |
| `packages/e2e`       | dev 環境に対する E2E テスト（Playwright）                                                               |

## 開発コマンド

開発は Claude Code のクラウドのセッションを基本にする（手元の環境の設定ファイルは置かない）。手元で作業する場合は、Node.js 24 を入れる。AWS を直接操作する作業（初回セットアップ、運用手順書の調査など）には、AWS CLI も要る。

```bash
npm install
npm run typecheck   # 型チェック
npm test            # ユニットテスト
npm run lint        # Biome
```

### E2E テスト（dev 環境）

デプロイ済みの dev 環境に対して、受験の発行 → 候補者の回答・提出 → 採点者の割り当て → 採点・確定までと、管理画面（利用者・受験・採点結果・課題・監査ログ）を Playwright で確かめる。あわせて、CloudFront が付ける CSP（`packages/infra/lib/web.ts`）の違反が無いことも確かめる。

```bash
npx -w @provenix/e2e playwright install chromium   # 初回のみ
npm run e2e

# デプロイ前の画面の変更を試す場合は、ローカルの SPA（「ローカルで SPA を動かす」）に向ける
PROVENIX_E2E_BASE_URL=http://localhost:5173 npm run e2e
```

上のコマンドは、手元から流す場合のもの。手元の環境がなくても、次のとおり GitHub Actions から流せる。

- Actions → **E2E** → **Run workflow** で、ブランチに `develop` を選んで実行する（`.github/workflows/e2e.yml`）。自動では動かない。デプロイの途中には流さない（新しい画面に切り替わる途中で失敗しうる）
- AWS の認証は OIDC で、E2E 専用のロール `provenix-github-e2e` を使う。ロールは `Provenix` スタックが dev にだけ作る（`packages/infra/lib/e2e-role.ts`）。Secret は、デプロイ用の `AWS_ROLE_ARN` からアカウントを読むだけで、追加の登録は要らない
- 公開リポジトリのため、ログに出すのは、テスト名・成否・失敗した場所（ファイルと行）・エラーの種類の名前・AWS に拒否された操作の名前だけ（`packages/e2e/src/public-reporter.ts`）。比べた値やエラーの文は出さず、トレース・画面の写真・HTML の報告も残さない。詳しい内容が要るときは手元で流す
- E2E が AWS の新しい操作を使うようになったら、ロールの権限にも足す

テストの内容と決まりは次のとおり（どちらから流しても同じ）。

- 手元から流すときは、dev アカウントの AWS 認証情報が必要（管理 CLI と同じ）。対象は dev に固定しており、prod には実行できない
- ログインはメール OTP のため自動化できない。テストの仕組みが IAM でログインのセッションを DynamoDB に作り、その ID を Cookie に入れて画面を開く（docs/design.md §17.10）。作ったセッションは終了時に消す。**OTP を入力するログイン画面はテストの対象外**（マージ後に手動で確かめる）
- テスト用の候補者（`e2e-cand-…@example.com`）は実行ごとに作り、終了時に `user:purge` と同じ処理で削除する（途中で失敗しても、取消・採点の確定をしてから削除する）
- 採点者 `e2e-grader@example.com` は削除できないため使い回す。終了時に、その実行で作ったセッションを消す
- 管理画面のテストは、dev に常設の管理者 `e2e-admin@example.com` を使う（なければ `npm run admin -- -e dev admin:add --email e2e-admin@example.com --name "E2E 管理者"` で登録する）。e2e-grader への管理者のロールの付与と削除を画面から行い、終了時に e2e-grader を採点者だけに戻す。実行ごとの候補者を画面から登録・無効化し、終了時に削除する。セッションの扱いは e2e-grader と同じ
- 受験の管理画面のテストは、実行ごとの候補者に画面から受験を発行し、e2e-grader の割り当て・期限の変更・取消と、採点結果の CSV の出力を行う。ダウンロードした CSV は Playwright の一時ファイルのまま読み、コピーしない。候補者は終了時に削除する
- 課題の管理画面のテストは、実行ごとに `e2e-exam-…` の課題を画面で作って公開し、その課題への受験の発行、CLI で新しい版を投入した後の作り直し、保存していない変更の確認を確かめる。課題は終了時に IAM の権限で削除する（`@provenix/admin-cli/testing` の `deleteE2eExam`。dev の `e2e-exam-` で始まる課題だけ消せる）
- 課題 `exams/sample-2026` を投入する（内容が同じなら何もしない）
- **CSP の違反**：各テストで開いた画面の `securitypolicyviolation` を集め、1 件でもあればそのテストを失敗にする（`openPage` の後片付けで、`expect.soft` で確かめる。テスト本体の失敗と違反の両方が報告に出る）。失敗のメッセージには、違反した項目（`violatedDirective`）・読み込もうとしたもの（`blockedURI`）・画面を出す。画面の動きに出ない違反（画像・スタイルの読み込みが止められたなど）や、ライブラリの追加・外部への通信で CSP の許可を足し忘れたことに気づくため
  - ローカルの SPA（`PROVENIX_E2E_BASE_URL=http://localhost:5173`）には CSP が付かないため、違反は常に 0 件になり、確かめられない。CSP に関わる変更は、dev にデプロイした後の `npm run e2e` で確かめる
  - ブラウザは Chromium（`Desktop Chrome`）だけ。画面はエンジンで差が出やすい機能（Worker・`eval`）を使っていないため、WebKit（Safari）は足していない（`blob:` は採点結果の CSV のダウンロードにだけ使う）
- 通常の CI（`npm test`）には含めない。失敗時のスクリーンショットとトレースは `packages/e2e/test-results/` に出る。トレースにはセッション ID（Cookie）を含む通信が残るため、共有しない（確認後に削除する）

## デプロイ（GitHub Actions）

| ブランチ  | デプロイ先 | 備考                                                |
| --------- | ---------- | --------------------------------------------------- |
| `develop` | dev        | push で自動デプロイ                                 |
| `master`  | prod       | push で自動デプロイ（Environment の承認設定を推奨） |

- `.github/workflows/deploy.yml`: デプロイ先の判定 → lint / 型チェック / テスト → SPA ビルド → `cdk deploy`。手動実行（workflow_dispatch）も可能。prod へは手動実行でも master からだけ（判定は `packages/infra/lib/deploy-env.ts`、UT あり）
- `.github/workflows/ci.yml`: PR で lint / 型チェック / テスト / SPA ビルド / `cdk synth`（`Provenix`・`Provenix-ci` を dev・prod の両方の設定で）
- `.github/workflows/e2e.yml`: dev に対する E2E。手動実行だけ（「[E2E テスト](#e2e-テストdev-環境)」）
- `.github/workflows/claude.yml`: Issue・PR のコメントなどに `@claude` と書くと、GitHub Actions の中で Claude Code が動き、調査・実装・PR の作成をする。動かせるのはリポジトリの持ち主だけ。AWS の認証は渡さない。使い方は「[コメントから Claude に頼む](#コメントから-claude-に頼む)」
- AWS 認証は OIDC（GitHub にアクセスキーを置かない）
- 画面 URL は当面 CloudFront の既定ドメイン（`https://xxxx.cloudfront.net`）。公開リポジトリのため、URL はデプロイのログやサマリーに出さない。CloudFormation のスタック `Provenix` の Outputs（`WebUrl`）で確かめる（コマンドは [docs/runbook.md](docs/runbook.md) 1 章）

### 初回セットアップ（環境ごとに 1 回、管理者がローカルで実施）

前提: AWS 認証情報（`aws configure sso` → `aws sso login --profile <profile>`、`export AWS_PROFILE=<profile>`）。
リージョンは既定で `ap-northeast-1`（変更する場合は CDK・CLI とも `PROVENIX_REGION` を設定）。

#### 1. SES の送信元アドレスを検証する

Cognito の Email OTP は SES 経由の送信が必須。送信元ドメインは未決定のため、dev では個人などのメールアドレスを送信元として検証する。

```bash
aws sesv2 create-email-identity --email-identity sender@example.com
# 届いた確認メールのリンクをクリック
```

SES がサンドボックスの間は **受信者のアドレスも検証が必要**。テストで使う候補者・採点者のアドレスも同様に検証する。

#### 2. CDK ブートストラップと GitHub 用デプロイロールの作成

```bash
# dev の例。prod では bootstrap・deploy の両方を -c env=prod にする
# （ロールは GitHub の Environment ごとに信頼する。prod の手順は docs/runbook.md 4 章）
npm ci
# デプロイ先のアカウント ID（必須）。認証情報のアカウントと違えば CDK がデプロイを拒む
export PROVENIX_ACCOUNT_ID=<ACCOUNT_ID>
# bootstrap もアプリを読み込むため、-c env・-c ci が要る（ブートストラップの内容には影響しない）
npm run cdk -- bootstrap aws://<ACCOUNT_ID>/ap-northeast-1 -c env=dev -c ci=true
npm run cdk -- deploy Provenix-ci -c env=dev -c ci=true
# 出力 DeployRoleArn を控える
```

dev と prod は別の AWS アカウントに作り、スタック名（`Provenix` / `Provenix-ci`）とリソース名はどちらも同じにする。デプロイ先のアカウント ID（`PROVENIX_ACCOUNT_ID` または `-c account=...`）と環境の設定（`-c env=dev|prod`）はどちらも必須で、認証情報のアカウントが `PROVENIX_ACCOUNT_ID` と違えば CDK がデプロイを拒む（取り違えて別の環境のスタックを上書きしないため）。GitHub Actions では、`AWS_ROLE_ARN` のアカウントを使う。

AWS アカウントに GitHub の OIDC プロバイダが既にある場合（例: 他のシステムと共用している dev のアカウント）は
`-c oidcProviderArn=arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com` を付ける。

#### 3. GitHub の Environment を設定する

リポジトリの Settings → Environments で `dev`（prod の場合は `prod`）を作成し、以下を設定する。

| 種別                | 名前                           | 値                                                                                                                                                   |
| ------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Secret              | `AWS_ROLE_ARN`                 | 手順 2 の `DeployRoleArn`                                                                                                                            |
| Secret              | `PROVENIX_FROM_EMAIL`          | 手順 1 で検証した送信元アドレス                                                                                                                      |
| Secret（prod のみ） | `PROVENIX_ALARM_EMAIL`         | アラームの通知先（prod は必須。未設定だとデプロイが失敗する）                                                                                        |
| Secret（任意）      | `PROVENIX_SES_VERIFIED_DOMAIN` | 送信元をドメイン単位で SES に認証した場合のドメイン。`PROVENIX_FROM_EMAIL` は @ 以降がこのドメインと完全に一致するアドレスにする（サブドメイン不可） |
| Variable（任意）    | `PROVENIX_REGION`              | 既定 `ap-northeast-1`                                                                                                                                |
| Deployment branches | —                              | dev: `develop`、prod: `master` のみに制限                                                                                                            |
| Required reviewers  | —                              | prod は設定を推奨                                                                                                                                    |

公開リポジトリのため、ログに出て困る値は **Secret** にする（Variable の値は、ステップの見出しにそのまま出る）。必須の Secret がないと、デプロイは最初に止まる。ログに出さないための決まりは次のとおり。

- AWS の認証は自前のアクション（`.github/actions/aws-oidc`）で行う。`aws-actions/configure-aws-credentials` は、アカウント ID を割り出せるロールの ID をログに出すため使わない
- デプロイの前に、今のスタックの Outputs とスタック ID を伏せる。CDK が最後に出す Outputs と Stack ARN も表示しない

#### 4. デプロイ

`develop` に push するとデプロイされる。

#### 5. ユーザー登録とログイン確認

```bash
npm run admin -- -e dev candidate:add --email cand@example.com --name "候補 太郎"
npm run admin -- -e dev grader:add    --email grader@example.com --name "採点 花子"
npm run admin -- -e dev candidate:list
```

- 候補者: `<WebUrl>/login`
- 採点者: `<WebUrl>/grader/login`
- 管理者: `<WebUrl>/admin/login`

### ローカルからのデプロイ（緊急時など）

```bash
export PROVENIX_FROM_EMAIL=sender@example.com
export PROVENIX_ACCOUNT_ID=<DEV_ACCOUNT_ID>
npm run deploy -- Provenix -c env=dev

# prod はアラームの通知先も必須
export PROVENIX_ALARM_EMAIL=ops@example.com
# 送信元をドメイン単位で認証している場合は、ドメインも必ず指定する（指定しないとアドレスの ID に切り替わる）
export PROVENIX_SES_VERIFIED_DOMAIN=recruit.example.co.jp
export PROVENIX_ACCOUNT_ID=<PROD_ACCOUNT_ID>
npm run deploy -- Provenix -c env=prod
```

prod の初回デプロイ後、通知先に SNS の確認メールが届く。リンクを承認するまでアラームは通知されない。
通知先を変えるときは、新しい値で再デプロイし、新しいアドレスで確認メールを承認する。

### ローカルで SPA を動かす

```bash
# /api はデプロイ済み環境へプロキシする（WebUrl を指定）。ログインは API 経由で、Cookie は localhost に付く
PROVENIX_WEB_URL=https://xxxx.cloudfront.net npm run web:dev   # http://localhost:5173
```

## コメントから Claude に頼む

Issue・PR のコメントに `@claude` と書くと、GitHub Actions（`.github/workflows/claude.yml`）の中で Claude Code が動く。進め方は [.claude/WORKFLOW.md](.claude/WORKFLOW.md) のとおり。

### 頼み方

1. Issue に作業の目的と内容を書き、コメントで `@claude この Issue を進めて` と頼む。Claude は調査結果と方針をコメントし、コードは変えずに止まる。
2. 方針でよければ `@claude 承認。進めて` とコメントする。Claude が実装し、PR の作成・レビューと対応・CI の確認まで進めて、結果をコメントでまとめる。直してほしいところがあれば、承認の代わりに `@claude` を付けて書く。
3. マージは人が行う。結果のまとめが付くまでは、レビューが続いているのでマージしない。

PR ができたあとの直しは、Issue ではなく、その PR に `@claude` を付けてコメントで頼む。依頼はリポジトリ全体で 1 つずつ順に動く。前の依頼の途中で同じ PR に次を頼むと、後の依頼は順番を待つが、待っている間に前の依頼が push すると、後の依頼はエラーで止まる。前の依頼が終わってから、頼みたいことを 1 回のコメントにまとめて書く。

### 動かせる人

- 動かせるのは、リポジトリの持ち主だけ。ほかのアカウントのコメントでは動かない（実行が Skipped になる）。
- `@claude` の前後には半角の空白を入れる（後ろは `.` `,` などでもよい）。空白がないと `Check the mention` のステップがエラーになる。

### 動かないとき

`https://github.com/<owner>/<repo>/actions/workflows/claude.yml` を開き、コメントを書いた時刻の実行を見る。Claude 自身のコメントでも灰色（Skipped）の実行が増えるので、赤・黄・緑の実行を先に見る。

トークン（Secret の `CLAUDE_CODE_OAUTH_TOKEN`）の期限が切れたときは、作り直す。

1. Claude Code の入ったターミナルで `claude setup-token` を実行し、表示された文字列をコピーする。
2. `https://github.com/<owner>/<repo>/settings/secrets/actions` を開き、`CLAUDE_CODE_OAUTH_TOKEN` の鉛筆のボタンを押して、新しい文字列を貼って保存する。⚠️ トークンはチャット・Issue・PR に貼らない。

## 管理 CLI

```bash
npm run admin -- -e <dev|prod> <command> [options]
npm run admin -- --help
```

| コマンド                                                                                      | 内容                                                                                                                                                            |
| --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `candidate:add --email --name` / `grader:add --email [--name]` / `admin:add --email [--name]` | 登録（新規登録では `--name` が必須）。登録済みの採点者・管理者に対する `grader:add` / `admin:add` はロールの付与（`--name` は不要。兼任。次のログインから有効） |
| `candidate:list` / `grader:list` / `admin:list`                                               | 一覧（ロールを表示）                                                                                                                                            |
| `candidate:disable --email` / `grader:disable --email` / `admin:disable --email`              | 無効化（ほかのロールも含めてログインできなくなる。コマンド名のロールを持たない相手はエラー）                                                                    |
| `grader:remove --email` / `admin:remove --email`                                              | ロールを外す（最後のロールは外せない。即時に無効）                                                                                                              |
| `user:migrate-roles`                                                                          | 利用者のロールを複数ロールの形式に移行する（Step 7 のデプロイ後に 1 回。何度実行してもよい）                                                                    |
| `exam:publish --dir exams/<examId> [--dry-run]`                                               | 課題定義を検証して投入（新しい版を作成。同じ内容なら何もしない）                                                                                                |
| `exam:list`                                                                                   | 課題と最新版の一覧                                                                                                                                              |
| `attempt:issue --email --exam --deadline YYYY-MM-DD [--force]`                                | 受験を発行（最新版、期限 = 指定日 23:59 JST。当日指定は `--force`）                                                                                             |
| `attempt:extend --attempt --deadline YYYY-MM-DD [--force]`                                    | 受験期限を変更（期限切れ `EXPIRED` からの復帰を含む。提出済み・取消は不可）                                                                                     |
| `attempt:cancel --attempt`                                                                    | 受験を取消（未着手・受験中のみ。保存済みの回答は残す。元に戻せない）                                                                                            |
| `attempt:list [--status]`                                                                     | 受験の一覧（期限切れはバッチ前でも `EXPIRED` と表示）                                                                                                           |
| `attempt:assign --attempt --grader <email...>`                                                | 採点者を割り当て（複数可。EXPIRED / CANCELED は不可。割り当ての解除は未対応）                                                                                   |
| `result:export --exam [--out results.csv]`                                                    | 採点結果を CSV 出力（受験 × 採点者ごとに 1 行。候補者の個人情報を含む）                                                                                         |
| `user:purge --email`                                                                          | 候補者の個人データを削除（Cognito・DynamoDB・S3 の全バージョン）。採点が終わっていない受験があると拒否。dev でも確認あり。元に戻せない                          |
| `audit:list [--month YYYY-MM] [--action]`                                                     | 監査ログの一覧（JST の月ごと、新しい順。既定は今月）                                                                                                            |

prod に対する変更操作は確認プロンプトが出る（`-y` で省略）。

### 例: サンプル課題で受験を発行する

```bash
npm run admin -- -e dev exam:publish --dir exams/sample-2026
npm run admin -- -e dev attempt:issue --email cand@example.com --exam sample-2026 --deadline 2026-12-31
```
