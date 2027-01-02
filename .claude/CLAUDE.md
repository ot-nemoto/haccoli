# このリポジトリの開発ルール

## 開発手順

@WORKFLOW.md

## このプロジェクトの注意

### 作業の前に読むもの

- 構成・コマンド・デプロイは `README.md`、設計は `docs/design.md`、運用は `docs/runbook.md`。
- 仕様・画面・API・運用の手順を変えるときは、関係する資料も同じ PR で直す。

### 検証

PR を出す前に、CI（`.github/workflows/ci.yml`）と同じ確認を通す。Node.js は 24 を使う。

- `npm ci` のあと、`npm run lint`・`npm run typecheck`・`npm test`・`npm run web:build`。整形の自動修正は `npm run format`。
- CDK synth は、次の 4 つを 1 つずつ実行する。AWS の認証は要らないが、環境変数 `PROVENIX_ACCOUNT_ID`・`PROVENIX_FROM_EMAIL`・`PROVENIX_ALARM_EMAIL` に CI と同じダミー値が要る（`claude.yml` では設定済み）。

  ```bash
  npm run cdk -- synth Provenix -c env=dev --quiet
  npm run cdk -- synth Provenix -c env=prod --quiet
  npm run cdk -- synth Provenix-ci -c env=dev -c ci=true --quiet
  npm run cdk -- synth Provenix-ci -c env=prod -c ci=true --quiet
  ```

- E2E は、デプロイ済みの dev に対して流すため、PR を出す前には流せない。マージのあとに、GitHub Actions の手動実行（`.github/workflows/e2e.yml`、ブランチは `develop`）か、dev の AWS の認証がある手元（`npm run e2e`）で流す。**手動実行も、ユーザーから指示があったときだけ行う。** E2E での確認が要る変更は、確認事項に「（マージの後）E2E」と書く。

### ブランチとデプロイ

- `develop`（デフォルトブランチ）へのマージで dev に、`master` へのマージで prod に、自動でデプロイされる。PR は `develop` 宛てに作る。`master` は、prod を作るまでない。
- Dependabot の PR（`.github/dependabot.yml`）は、Issue がなくてよい。
- デプロイ（`npm run deploy`・ワークフローの手動実行）と、管理 CLI（`npm run admin`）の実行は、ユーザーから指示があったときだけ行う。

### 守ること

- 公開リポジトリで、候補者の個人情報を扱うシステムなので、個人情報・実在のメールアドレス・AWS のアカウント ID・ロールの ARN・秘密の値を、コード・資料・Issue・PR に書かない。例には `example.com` や `<ACCOUNT_ID>` を使う。
- 採点結果の CSV と、E2E のトレース（セッション ID を含む）は、コミットも共有もしない。
- ワークフローで使うアクションは、コミットの SHA で固定し、後ろのコメントに版を書く。

### ルールのファイルの扱い

- `.claude/` の `WORKFLOW.md`・`settings.json`・`hooks/`・`skills/`・`RULES_VERSION` は、別のリポジトリ（開発の土台）から配布している。このリポジトリでは書き換えない。合わない点は、Issue に「## 土台に持ち帰る知識」として書き、ユーザーに伝える。
- この `CLAUDE.md` は、このリポジトリのもの。自由に書き換えてよい。
