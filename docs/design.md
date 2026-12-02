# 採用課題試験管理システム 設計書（MVP）

- ステータス: Draft v1.5
- 対象: MVP（最小構成）
- 前提スタック: TypeScript / Node.js（devcontainer: `typescript-node:24`）、AWS

### 改訂履歴

| 版   | 内容                                                                                                                                                                                                                                                                  |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v0.1 | 初版                                                                                                                                                                                                                                                                  |
| v0.2 | 未決事項への回答を反映：受験期限（日数指定）、回答形式（記述/選択/コード・ファイル・GitHub URL）、複数採点者、採点者への氏名表示（メール非表示）、管理操作の CLI 化                                                                                                   |
| v0.3 | 受験期限を **日付指定** に変更、期限切れは **未提出（EXPIRED）** 扱い、コード提出を **zip アップロードのみ** に限定（エディタ入力・GitHub URL は対象外へ）、提出ファイル上限 20MB で確定                                                                              |
| v0.4 | 監視を **最小構成**（API エラー、SES バウンス率・苦情率）に絞り、prod のみ設定。概算コストを内訳付きで更新                                                                                                                                                            |
| v0.5 | `candidate:import` と CLI の監査ログを後続フェーズへ。運用手順書（[runbook.md](runbook.md)）を追加                                                                                                                                                                    |
| v0.6 | 管理者ロール（Cognito の `admin`）と管理画面を Phase 2 として追加（§14）。IAM で CLI を実行する管理者をスーパー管理者と呼ぶ。監査ログを管理画面と同時に実装する                                                                                                       |
| v0.7 | 監査ログを業務データと **別のテーブル** に保存する（§14.4、D13）。記録する操作と内容を確定                                                                                                                                                                            |
| v0.8 | 管理者 API を別の Lambda に分けて実装（§14.3・§14.6）。最後の管理者の保護をトランザクションで原子的にし、無効化を DynamoDB → Cognito の順にする                                                                                                                       |
| v0.9 | 管理者 API に受験の閲覧・操作を追加（§14.6）。一覧は GSI2 を状態ごとに Query し、期限処理の前でも期限を過ぎた未提出を期限切れとして扱う。ダッシュボードの集計 API                                                                                                     |
| v1.0 | 課題の作成・編集の API（§14.5・§14.6）。下書きは元にした公開版を持ち、その後に別の版が公開されていたら公開を拒否する。未公開の課題には受験を発行できない                                                                                                              |
| v1.1 | 採点を問題ごとの段階評価（3 段階・5 段階）にし、配点・正解・採点基準をなくす。採点者全員が、提出済みのすべての受験の回答と全員の評価を見られる。最終判断はツールの外（§15、D3・D14）                                                                                  |
| v1.2 | 課題の問題をセクション（見出し・説明文）に分け、「1-1」の番号で示す。すべての問題をどれかのセクションに入れる（§16）                                                                                                                                                  |
| v1.3 | 評価の段階の初期値（省略時の設定）を 5 段階から 3 段階にする（§15.2）                                                                                                                                                                                                 |
| v1.4 | ログインを操作中は自動で延長し（リフレッシュトークンでアクセストークンを更新）、ログインから 8 時間で再ログインにする（§4.2）                                                                                                                                         |
| v1.5 | ログインを BFF＋Cookie にする設計（§17。Step 12）。トークンはサーバー側だけが持ち、画面には HttpOnly の Cookie を渡す。新しいタブでもログインしたまま開ける。採点者と管理者を兼ねる人は 1 回のログインで両方を使う。要件を「ログインから 8 時間で再ログイン」に改める |

---

## 1. 目的とスコープ

採用候補者がオンラインで採用課題に取り組み、採点者がそれを採点するためのシステムを AWS 上に構築する。

### 1.1 MVP に含めるもの

| #   | 機能                                                                                                          | 利用者           | 提供形態     |
| --- | ------------------------------------------------------------------------------------------------------------- | ---------------- | ------------ |
| F1  | メールアドレス + ワンタイムパスコード（OTP）によるログイン（毎回 OTP 必須）                                   | 候補者・採点者   | 画面         |
| F2  | 候補者の事前登録（セルフサインアップ不可）                                                                    | 管理者           | CLI          |
| F3  | 採点者の事前登録                                                                                              | 管理者           | CLI          |
| F4  | 候補者への課題割り当て（＝受験の発行、**受験期限を日付で指定**）                                              | 管理者           | CLI          |
| F5  | 課題ページの表示・回答の途中保存・再開（記述／選択／ソースコード zip 提出）                                   | 候補者           | 画面         |
| F6  | 提出（完了）による課題終了・以降の編集ロック、期限到来時の受付終了（未提出扱い）                              | 候補者・システム | 画面・バッチ |
| F7  | 受験への採点者割り当て（**複数可**）                                                                          | 管理者           | CLI          |
| F8  | 割り当てられた回答の閲覧・採点（下書き保存／確定）。Step 10-2 からは提出済みのすべての回答と評価の閲覧（§15） | 採点者           | 画面         |
| F9  | 進捗・採点結果の一覧／CSV 出力                                                                                | 管理者           | CLI          |

### 1.2 MVP では対象外（後続フェーズ）

- 管理画面（MVP は CLI スクリプトで運用）→ **Phase 2 で追加**（§14）
- 管理画面からの課題（問題）編集 → MVP では課題定義を **リポジトリ内の JSON/Markdown で管理し、CLI で投入**。**Phase 2 で画面から作成・編集できるようにする**（§14.5）
- 候補者への招待メール自動送信（MVP は管理者が手動でリンクを連絡）
- 採点ルール（複数採点者の集計方法、選択式の自動採点など）→ **§15 で決定**。各採点者が問題ごとに段階評価とコメントを付け、全員の評価を並べて見せる。集計・最終判断はツールでは行わず、選択式の自動採点もしない
- コードのブラウザ内エディタ入力、GitHub URL による提出（MVP のソースコード提出は zip のみ）
- 提出コードの実行・自動テスト、マルウェアスキャン
- 期限処理バッチ失敗のアラーム（期限判定は書き込み時の条件チェックで担保されるため、バッチ失敗は表示上のステータスずれに留まる）
- 管理 CLI の `candidate:import`（CSV 一括登録）。MVP では `candidate:add` を 1 人ずつ実行する。監査ログは Phase 2 の Step 7 で実装した（§14.4）

---

## 2. アクター・ロール

| ロール             | 説明                                                                                                                                                                              | 利用手段                                                              |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `candidate`        | 候補者。自分に割り当てられた課題のみ閲覧・回答可能                                                                                                                                | 画面 `/login`                                                         |
| `grader`           | 採点者。割り当てられた受験（提出済み）を評価する。Step 10 からは、提出済みのすべての受験の回答と全員の評価を閲覧できる（§15）。**候補者の氏名は見えるがメールアドレスは見えない** | 画面 `/grader/login`                                                  |
| スーパー管理者     | すべての管理操作（個人データの削除を含む）                                                                                                                                        | **CLI スクリプト**（AWS の IAM 認証で実行。Cognito ユーザーではない） |
| `admin`（Phase 2） | 管理者。日常の運用（登録・課題・受験・割り当て・結果出力）。採点者と兼任できる（§14）                                                                                             | 画面 `/admin/login`                                                   |

画面利用者のロールは Cognito User Pool の **グループ**（`candidate` / `grader`、Phase 2 で `admin`）で表現し、トークンの `cognito:groups` クレームで API 側が認可する。Phase 2 では 1 人が `grader` と `admin` を兼ねられる（§14.2）。

---

## 3. アーキテクチャ

### 3.1 方針

- **フルサーバーレス**：常時起動コストを避け、利用頻度が低く波のある採用業務に合わせる
- **認証は自前実装しない**：Cognito のネイティブ「パスワードレス（Email OTP）」を利用
- **管理操作は CLI**：管理者は IAM 権限で AWS SDK を直接呼ぶ。管理用 API・管理画面を作らないことで MVP の攻撃面と実装量を減らす。**Phase 2 で管理者ロールと管理画面を追加し、CLI はスーパー管理者用として残す**（§14）
- **業務ロジックは共通化**：受験発行・状態遷移などのルールは `packages/core` に置き、Lambda と CLI の両方から使う（CLI だけルールが異なる、を防ぐ）
- **IaC は AWS CDK（TypeScript）**

### 3.2 構成図

```mermaid
flowchart LR
  subgraph Client
    B[ブラウザ<br/>React SPA<br/>候補者・採点者・管理者]
    ADM[管理者 CLI<br/>npm run admin]
  end

  subgraph AWS
    CF[CloudFront] --> S3W[(S3<br/>SPA静的ファイル)]
    B -->|HTTPS| CF
    B -->|InitiateAuth / RespondToAuthChallenge| COG[Cognito User Pool<br/>Email OTP]
    COG -->|OTPメール| SES[Amazon SES]
    B -->|JWT 付き API| APIGW[API Gateway HTTP API<br/>JWT Authorizer]
    APIGW -->|"/api/*（/api/admin/* 以外）"| L[Lambda: API<br/>候補者・採点者]
    APIGW -->|"/api/admin/*"| LA[Lambda: 管理者 API]
    L --> DDB[(DynamoDB)]
    L -->|署名付きURL発行| S3F[(S3<br/>提出ファイル)]
    LA --> DDB
    LA --> AUD[(DynamoDB<br/>監査ログ)]
    LA -->|ユーザー管理| COG
    LA -->|署名付きGET発行| S3F
    B -->|署名付きURLで直接 PUT/GET| S3F
    EB[EventBridge Scheduler<br/>1時間毎] --> LB[Lambda: 期限処理]
    LB --> DDB
    ADM -->|IAM / AWS SDK| COG
    ADM -->|IAM / AWS SDK| DDB
    ADM -->|IAM / AWS SDK| AUD
    ADM -->|"user:purge で全版を削除"| S3F
  end
```

Step 12（§17）で、ブラウザから Cognito への直接の呼び出しと JWT オーソライザーをやめ、API（Lambda）が Cognito を呼び、Cookie のセッションで認証する。

### 3.3 採用サービスと選定理由

| 領域         | 採用                                                                          | 理由 / 代替案                                                                                                     |
| ------------ | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| フロント配信 | S3 + CloudFront                                                               | 低コスト・定番                                                                                                    |
| フロント実装 | React + Vite（SPA）                                                           | 候補者・採点者・管理者の画面を 1 SPA にルーティングで収容。Markdown 表示はサニタイズ付きレンダラ                  |
| 認証         | Cognito User Pool（Essentials 機能プラン）の `USER_AUTH` フロー + `EMAIL_OTP` | 要件「メールにパスコード、毎回必須」にそのまま合致。**Email OTP 利用には SES 連携（DEVELOPER 送信）が必須**       |
| メール送信   | Amazon SES                                                                    | 送信元ドメインは別途決定（§9）。決定までは dev 環境で SES サンドボックス＋検証済みアドレスで開発                  |
| API          | API Gateway HTTP API + Lambda（Node.js）                                      | JWT Authorizer が Cognito と直結。Lambda 内は Hono。候補者・採点者用と管理者用の 2 関数に分ける（§14.3）          |
| DB           | DynamoDB（オンデマンド）                                                      | 低トラフィック・スキーマ単純・運用不要                                                                            |
| 提出ファイル | S3（非公開）+ 署名付き URL                                                    | Lambda を経由せずブラウザから直接アップロード／ダウンロード（Lambda のペイロード上限回避）                        |
| 期限処理     | EventBridge Scheduler + Lambda                                                | 期限切れ受験を未提出（EXPIRED）へ遷移。厳密な期限判定は書き込み時の条件チェックで担保し、バッチは状態の後片付け役 |
| 管理操作     | Node.js CLI（`packages/admin-cli`）                                           | 管理画面不要との方針による（MVP）。Phase 2 で管理画面を追加し、CLI はスーパー管理者用に残す（§14）                |
| IaC          | AWS CDK（TypeScript）                                                         | 言語統一                                                                                                          |

---

## 4. 認証設計

> **Step 12（§17）で変わる。** ログインは API（Lambda）経由で Cognito を呼び、トークンを画面に置かず、HttpOnly の Cookie でセッションを渡す。API の認証は JWT オーソライザーからセッションの確認に変わる。この節は Step 12 の実装の PR で、変わった後の形に書き直す

### 4.1 ログインフロー（候補者・採点者共通）

```mermaid
sequenceDiagram
  actor U as 利用者
  participant W as SPA
  participant C as Cognito
  participant S as SES
  participant A as API

  U->>W: メールアドレス入力
  W->>C: InitiateAuth(USER_AUTH, USERNAME=email, PREFERRED_CHALLENGE=EMAIL_OTP)
  C->>S: OTP 送信
  S-->>U: パスコードメール
  C-->>W: Challenge=EMAIL_OTP, Session
  U->>W: パスコード入力
  W->>C: RespondToAuthChallenge(EMAIL_OTP_CODE, Session)
  C-->>W: ID / Access / Refresh Token
  W->>A: GET /me (Authorization: Bearer)
  A-->>W: ロール・プロフィール
  W->>W: ロールとログイン画面が不一致ならエラー表示しサインアウト
```

### 4.2 設定方針

| 項目                           | 設定                                                                                                                                                                                                                                                                                                                                               | 意図                                                                                                                                                                                                                                                                                                  |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| セルフサインアップ             | 無効（`AllowAdminCreateUserOnly`）                                                                                                                                                                                                                                                                                                                 | 事前登録者のみ                                                                                                                                                                                                                                                                                        |
| ユーザー名                     | email（小文字正規化）                                                                                                                                                                                                                                                                                                                              |                                                                                                                                                                                                                                                                                                       |
| 登録時（CLI）                  | `AdminCreateUser` + `email_verified=true` + `MessageAction=SUPPRESS` + グループ付与                                                                                                                                                                                                                                                                | Cognito の招待メール（仮パスワード）を送らない                                                                                                                                                                                                                                                        |
| 認証方式                       | ファーストファクターは `EMAIL_OTP`（Cognito の仕様上 `PASSWORD` は無効化できないため、登録時に誰にも開示しないランダムパスワードを設定）。アプリクライアントは `ALLOW_USER_AUTH` のみ許可（CDK が必ず付ける `ALLOW_REFRESH_TOKEN_AUTH` を除く。リフレッシュトークンは、操作中のトークンの更新と、ログアウト時の失効に使う。§4.2 の Refresh Token） | 利用者がパスワードを知ることはなく、実質 OTP のみでログイン                                                                                                                                                                                                                                           |
| ユーザー存在エラー防止         | 有効                                                                                                                                                                                                                                                                                                                                               | 未登録メールの列挙を防ぐ（画面上は「登録済みならメールが届きます」）                                                                                                                                                                                                                                  |
| トークン保存                   | メモリ or sessionStorage（localStorage 不可）                                                                                                                                                                                                                                                                                                      | ブラウザを閉じたら再ログイン＝OTP 必須                                                                                                                                                                                                                                                                |
| Refresh Token                  | 8 時間。画面は、アクセストークンの期限の 5 分前から（API を呼ぶ前に）更新し、401 なら 1 回だけ更新して呼び直す。同時の呼び出しでも更新は 1 回にまとめる。ログアウト時に `RevokeToken` で失効                                                                                                                                                       | 操作している間はログインを保ち、**ログインから 8 時間、またはブラウザ（タブ）を閉じたら OTP で再ログイン**（v1.4。以前は 60 分で固定だったが、課題の編集の途中で切れたため変えた）。v1.5 で、要件を「ログインから 8 時間で再ログイン」に改めた（ブラウザを閉じたときの再ログインは保証しない。§17.1） |
| Access/ID Token 有効期限       | 60 分                                                                                                                                                                                                                                                                                                                                              | 受験期間は数日単位のため、候補者は複数回ログインして作業する前提。期限が近づいたらリフレッシュトークンで更新する（ログインから 8 時間まで）。更新できずに期限が切れたときは未保存入力を退避し再ログインを促す                                                                                         |
| ログアウト後のアクセストークン | API Gateway の JWT オーソライザーは失効を確認しないため、**有効期限（最長 60 分）まで API に通る**。SPA は sessionStorage から破棄する。無効化（`*:disable`）したユーザーは API が DynamoDB を参照して即時拒否                                                                                                                                     | 許容する。厳密化が必要になれば `jti` の拒否リスト（DynamoDB・TTL）を API で照合                                                                                                                                                                                                                       |
| 試行制限                       | Cognito 標準のレート制限。API はステージ全体で 200 rps / バースト 400（コスト上限）。送信元 IP 単位の制限は WAF のレートベースルール（prod で検討）                                                                                                                                                                                                | ブルートフォース・濫用対策。全体上限を低くしすぎると未認証リクエストだけで正規利用者が 429 になる                                                                                                                                                                                                     |

### 4.3 認可

- API Gateway の JWT Authorizer で署名・有効期限・`client_id` を検証
- Lambda ミドルウェアで `cognito:groups` を見てルート単位に認可
- **リソース単位の認可**（候補者は自分の受験のみ、採点者は自分に割り当てのある受験のみ。Step 10-2 からは、採点者の閲覧は提出済み以降のすべての受験、評価は割り当てのある受験のみ。§15.4）を必ずサーバー側で実施
- スーパー管理者は Cognito に存在しない。CLI 実行用の IAM ロール（Cognito 管理操作・業務データと監査ログの DynamoDB 読み書き・S3 の読み取りと削除〈`user:purge`〉）を CDK で作成し、スーパー管理者のみ引き受け可能にする（未実装）
- Phase 2 の管理者（`admin`）の認可は §14.3

---

## 5. 課題定義

課題は `exams/<examId>/` に置き、CLI（`exam:publish`）で DynamoDB に投入する。投入毎に `version` を採番し（最新版と同じ内容なら版を作らない）、受験はどの版で発行されたかを保持する（受験中に課題を直しても既存受験に影響しない）。Phase 2 からは管理画面でも作成・編集・公開できる（§14.5）。

```
exams/backend-2026/
├─ exam.json
├─ intro.md
├─ sections/
│  └─ basic.md
└─ questions/
   ├─ q1.md
   ├─ q2.md
   └─ q3.md
```

```jsonc
// exam.json（例）
{
  "examId": "backend-2026",
  "title": "バックエンドエンジニア採用課題",
  "intro": "intro.md",
  // 問題はセクションに分ける（§16）。番号は「1-1」「1-2」「2-1」
  "sections": [
    {
      "title": "基本問題",
      "body": "sections/basic.md", // セクションの説明文（任意）
      "questions": [
        {
          "qid": "q1",
          "type": "text",
          "body": "questions/q1.md",
          "maxLength": 20000,
          "evaluation": { "scale": 5, "comment": true } // 評価の設定（§15.2）
        },
        {
          "qid": "q2",
          "type": "choice",
          "body": "questions/q2.md",
          "multiple": false,
          "options": [{ "id": "a", "label": "..." }, { "id": "b", "label": "..." }],
          "evaluation": { "scale": 3, "comment": false }
        }
      ]
    },
    {
      "title": "実装",
      "questions": [
        {
          "qid": "q3",
          "type": "file",
          "body": "questions/q3.md",
          "file": { "maxSizeMB": 20, "extensions": [".zip"] }
        } // ソースコード提出
      ]
    }
  ]
}
```

### 5.1 回答形式

| type     | 入力 UI                                                          | 保存内容                                          |
| -------- | ---------------------------------------------------------------- | ------------------------------------------------- |
| `text`   | Markdown 対応テキストエリア（プレビュー付き）                    | `{ text }`                                        |
| `choice` | ラジオ／チェックボックス                                         | `{ selected: ["a"] }`                             |
| `file`   | zip ファイル選択 → S3 へ直接アップロード（提出前なら差し替え可） | `{ fileKey, fileName, size, sha256, uploadedAt }` |

- 問題ごとの評価の設定（`evaluation`。段階数・コメント欄の有無）は、**候補者向け API では除外**する（§15.2）。Step 10 より前の課題定義にあった採点情報（`rubric`：正解・配点・採点基準）はなくす

### 5.2 ソースコード（zip）提出の仕様

- 形式は `.zip` のみ、上限 **20MB**（課題定義で問題毎に 20MB 以下へ変更可）
- 拡張子チェックに加え、サーバー側でファイル先頭のマジックナンバー（`PK\x03\x04`）を検証
- サーバーで SHA-256 を記録し、採点画面に表示（提出物の同一性確認用）
- 採点者はダウンロードしてローカルで確認する（MVP ではシステム内での展開・プレビューは行わない）
- 課題文には「`node_modules` / ビルド成果物 / 秘密情報を含めない」旨を記載する運用とする

---

## 6. データモデル（DynamoDB シングルテーブル）

テーブル名: `haccoli`（PK: `PK`, SK: `SK`）、GSI1（`GSI1PK`, `GSI1SK`）、GSI2（`GSI2PK`, `GSI2SK`）

### 6.1 エンティティ

```mermaid
erDiagram
  USER ||--o{ ATTEMPT : "受験する(candidate)"
  EXAM ||--o{ EXAM_VERSION : "版"
  EXAM_VERSION ||--o{ ATTEMPT : "対象"
  ATTEMPT ||--o{ ANSWER : "回答"
  ATTEMPT ||--o{ ASSIGNMENT : "採点割当"
  USER ||--o{ ASSIGNMENT : "担当(grader)"
  ASSIGNMENT ||--o| GRADE : "採点結果"
```

| エンティティ         | PK                        | SK                                          | 主な属性                                                                                                                                                                                                      | GSI                                                                                 |
| -------------------- | ------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| User                 | `USER#<sub>`              | `PROFILE`                                   | email, name, roles（`Role[]`。移行前の `role` のみのアイテムは `[role]` として読む。§14.2）, disabled, createdAt                                                                                              | GSI1: `EMAIL#<email>` / `USER`                                                      |
| Exam                 | `EXAM#<examId>`           | `META`                                      | title, latestVersion（管理画面で作成し未公開の課題には無い）, updatedAt                                                                                                                                       |                                                                                     |
| ExamVersion          | `EXAM#<examId>`           | `V#<version>`（6 桁 0 埋め。例 `V#000001`） | version, title, 課題定義全体（definition。intro, sections[]〈見出し・説明文・questions[]〉。本文含む。§16）, publishedAt                                                                                      |                                                                                     |
| Attempt（受験）      | `ATTEMPT#<attemptId>`     | `META`                                      | candidateSub, **candidateName**・examTitle（非正規化）, examId, examVersion, status, issuedAt, **deadlineAt**, startedAt, submittedAt, expiredAt, canceledAt, gradedAt, assignmentCount（採点者の割り当て数） | GSI1: `CAND#<sub>` / `ATTEMPT#<issuedAt>`、GSI2: `STATUS#<status>` / `<deadlineAt>` |
| Answer               | `ATTEMPT#<attemptId>`     | `ANS#<qid>`                                 | qid, content（§5.1）, updatedAt, version（楽観ロック）                                                                                                                                                        |                                                                                     |
| Assignment           | `ATTEMPT#<attemptId>`     | `ASSIGN#<graderSub>`                        | graderName, candidateName・examTitle（非正規化）, assignedAt, status(ASSIGNED/DRAFT/DONE), finalizedAt                                                                                                        | GSI1: `GRADER#<sub>` / `ASSIGN#<assignedAt>`                                        |
| Grade                | `ATTEMPT#<attemptId>`     | `GRADE#<graderSub>`                         | items: {qid: {level?, comment?}}（Step 10 より前は `score`）, overallComment, version（楽観ロック）, updatedAt, finalizedAt                                                                                   |                                                                                     |
| ExamDraft（Phase 2） | `EXAM#<examId>`           | `DRAFT`                                     | 編集中の課題定義, version（楽観ロック）, baseVersion（元にした公開版）, publishedVersion, updatedAt, updatedBy（§14.5）                                                                                       |                                                                                     |
| Session（Step 12）   | `SESSION#<ID の SHA-256>` | `SESSION`                                   | sub, groups, loginAt, expiresAt, ttl（DynamoDB の TTL で消す。§17.3）                                                                                                                                         |                                                                                     |
| AuditLog（Phase 2）  | `AUDIT#<yyyymm>`          | `<timestamp>#<uuid>`                        | actor, action, target, detail, status（**別テーブル**。§14.4）                                                                                                                                                |                                                                                     |

- 受験 1 件に回答・割り当て・採点を同一 PK でぶら下げ、1 クエリで全体を取得
- 監査ログ（AuditLog）だけは別のテーブル（`haccoli-audit`）に保存する。業務データと一緒に読むことがなく、保持・権限が違うため（§14.4、D13）
- 課題定義は 1 版 1 アイテム（400KB 制約内に収まる想定。超える場合は本文を S3 に逃がす）
- 採点者向けレスポンスは **candidateName のみ**を返し、email は返さない（API のレスポンス型で email を持たない専用 DTO を定義して漏洩を防ぐ）
- Grade は「問題ごとの段階評価（`level`）＋コメント」と総評。集計はしない（§15.3）

### 6.2 提出ファイル（S3）

- バケット: 非公開、SSE-S3 暗号化、バージョニング有効、パブリックアクセスブロック
- キー: `attempts/<attemptId>/<qid>/<uuid>/<sanitizedFileName>`
- アップロード: API が **署名付き POST**（`content-length-range` 条件でサイズ制限、有効期限 5 分）を発行 → ブラウザから直接送信 → 回答保存 API で `fileKey` を登録（サーバーで `GetObject` によりプレフィックス・サイズ・先頭バイトを検証。下記）
- ダウンロード（採点者）: API が割当確認後に署名付き GET URL（有効期限 5 分、`Content-Disposition: attachment`）を発行
- 期限後はアップロード URL を発行しない
- ライフサイクル: 差し替え時に API が旧ファイルを削除し、バージョニングの旧版は 30 日後に削除（それまでは復元可能）
- 既知の制約: アップロードしたが回答として登録しなかったファイル（登録前にタブを閉じた等）は残る。件数・容量が問題になれば、未登録ファイルの棚卸しを CLI に追加する
- バケット CORS は CloudFront のオリジン（dev は `http://localhost:5173` も）からの POST のみ許可。CSP の `connect-src` にバケットのエンドポイントを追加
- 検証（HeadObject の代わりに GetObject で全体を読む）: サイズ・先頭 4 バイト・SHA-256 を 1 回の読み込みで求める。API の Lambda はメモリ 1024MB・タイムアウト 25 秒

### 6.3 受験ステータス遷移

```mermaid
stateDiagram-v2
  [*] --> NOT_STARTED: 管理者が受験発行（期限日を指定）
  NOT_STARTED --> IN_PROGRESS: 候補者が開始
  IN_PROGRESS --> IN_PROGRESS: 途中保存
  IN_PROGRESS --> SUBMITTED: 候補者が提出
  NOT_STARTED --> EXPIRED: 期限到来（未着手・未提出）
  IN_PROGRESS --> EXPIRED: 期限到来（着手済み・未提出）
  SUBMITTED --> GRADING: 採点者が採点開始
  GRADING --> GRADED: 全割当採点者が確定
  GRADED --> GRADING: 管理者が採点者を追加
  NOT_STARTED --> CANCELED: 管理者が取消
  IN_PROGRESS --> CANCELED: 管理者が取消
  EXPIRED --> NOT_STARTED: 管理者が期限延長（未着手だった場合）
  EXPIRED --> IN_PROGRESS: 管理者が期限延長（着手済みだった場合）
```

### 6.4 受験期限

- 管理者は受験発行時に **期限日（`YYYY-MM-DD`）** を指定する。`deadlineAt` は **その日の 23:59:59 JST**（内部は UTC の ISO 8601 で保存）
- 過去日・当日以前の指定は CLI でエラー（`--force` で当日指定のみ許可）
- 期限の判定は **サーバー時刻のみ**で行う。開始・回答保存・提出（と取消）は DynamoDB の条件式 `deadlineAt > :now` で拒否し、アップロード URL の発行は読み取った受験の期限をサーバー時刻で判定して拒否する（バッチの実行タイミングに依存しない）
- **期限到来時は未提出扱い**：EventBridge Scheduler で 1 時間毎に期限処理 Lambda を起動し、GSI2（`STATUS#NOT_STARTED` / `STATUS#IN_PROGRESS` を `deadlineAt <= now` で検索）から対象を抽出して `EXPIRED` に遷移
- `EXPIRED` の受験は採点対象外（採点者に割り当て不可）。途中保存された回答は削除せず保持し、管理者は管理画面の受験の詳細（§14.7）で参照できる（CLI には回答を表示するコマンドはない）
- 期限延長は CLI（`attempt:extend --deadline YYYY-MM-DD`）で可能。`EXPIRED` からも延長でき、`startedAt` の有無で `NOT_STARTED` / `IN_PROGRESS` に戻す
- 画面には期限日時と残り日数を常時表示

---

## 7. API 設計

ベースパス `/api`。全エンドポイント JWT 必須（Authorizer）。Step 12 から、ログインの API（`/api/auth/*`）を除き Cookie のセッション必須（§17.5）。MVP では管理系 API は持たない（CLI が直接 AWS を操作）。Phase 2 の管理者 API は §14.6。

### 7.1 共通

| Method | Path  | 説明               |
| ------ | ----- | ------------------ |
| GET    | `/me` | 自分のロール・氏名 |

### 7.2 候補者（group: candidate）

| Method | Path                                                       | 説明                                                                                                                                                           |
| ------ | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/candidate/attempts`                                      | 自分の受験一覧（期限・ステータス）                                                                                                                             |
| GET    | `/candidate/attempts/{attemptId}`                          | 冒頭説明＋課題本文（セクションの見出し・説明文を含み、評価の設定を除外）＋保存済み回答＋ステータス。**問題・回答は開始後のみ返す**（未着手の間は冒頭説明のみ） |
| POST   | `/candidate/attempts/{attemptId}/start`                    | 開始                                                                                                                                                           |
| PUT    | `/candidate/attempts/{attemptId}/answers/{qid}`            | 途中保存（`version` による楽観ロック、型ごとのバリデーション）                                                                                                 |
| POST   | `/candidate/attempts/{attemptId}/answers/{qid}/upload-url` | ファイル提出用の署名付き POST 発行                                                                                                                             |
| POST   | `/candidate/attempts/{attemptId}/submit`                   | 提出。未回答問題があれば警告（提出は可能）、以降ロック                                                                                                         |

- エラーは `{ error: { code, message } }`。`404 NOT_FOUND`（他人の受験も同じ）、`400 VALIDATION`、`409 VERSION_CONFLICT`（楽観ロックの競合）、`409 INVALID_STATE`（提出済み・期限切れ・未開始など）
- ステータスは期限処理バッチの実行前でも、期限到来済みで未提出なら `EXPIRED` として返す

途中保存の UX:

- 入力後数秒のデバウンスで自動保存 ＋「保存」ボタン、最終保存時刻を表示
- 別タブ・別端末で同時編集された場合は 409 → 「他の画面で更新されています」通知
- トークン期限切れ時は未保存入力を sessionStorage に退避し、再ログイン後に復元

### 7.3 採点者（group: grader）

| Method | Path                                                      | 説明                                                                                                                                                                             |
| ------ | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/grader/assignments`                                     | 自分の担当一覧（候補者氏名・課題名・提出日時・採点状況）                                                                                                                         |
| GET    | `/grader/attempts/{attemptId}`                            | 課題（セクションの見出し・説明文と評価の設定を含む。§16）＋回答＋自分の採点（**email は含まない**）。Step 10-2 からは割り当てが無くても返し、ほかの採点者の評価も含める（§15.5） |
| POST   | `/grader/attempts/{attemptId}/answers/{qid}/download-url` | 提出ファイルの署名付き GET 発行                                                                                                                                                  |
| PUT    | `/grader/attempts/{attemptId}/grade`                      | 採点の下書き保存                                                                                                                                                                 |
| POST   | `/grader/attempts/{attemptId}/grade/finalize`             | 採点確定                                                                                                                                                                         |

- 他の採点者の評価は、Step 10-2 から見せる。確定した評価は、割り当ての有無・自分の評価の状態を問わず、採点者全員が見られる（§15.4）
- 採点の確定後は変更できない（採点者・CLI とも。修正手段は MVP では設けない）
- 初回の下書き保存で受験を `GRADING`、割り当てられた全採点者が確定したら `GRADED` にする。`GRADED` の受験に採点者を追加した場合は `GRADING` に戻す
- 割り当ての解除は MVP では CLI を用意しない（誤って割り当てた場合は DynamoDB を直接操作）
- `result:export` の CSV は UTF-8（BOM 付き）。`= + - @` 等で始まる値は先頭に `'` を付けて無害化（CSV インジェクション対策）。候補者の個人情報を含むため、出力ファイルは所有者のみ読み書き可能にする

---

## 8. 管理 CLI

`npm run admin -- -e <dev|prod> <command>` で実行。AWS の認証情報（管理者用 IAM）と環境（`-e, --env`）を指定する。prod の変更操作と `user:purge` は確認を求める（`-y, --yes` で省略）。コマンドとオプションの一覧は [README](../README.md) の「管理 CLI」

| コマンド                                                                               | 内容                                                                                           |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `candidate:add --email --name` / `candidate:list`                                      | 候補者登録（Cognito ユーザー作成 + グループ + User 保存）・一覧                                |
| `candidate:import --csv`                                                               | CSV 一括登録（**後続フェーズ**）                                                               |
| `candidate:disable --email`                                                            | 無効化（コマンド名のロールを持たない相手はエラー。`grader:disable`・`admin:disable` も同じ）   |
| `grader:add --email [--name]` / `grader:list` / `grader:remove` / `grader:disable`     | 採点者登録（新規は `--name` 必須。登録済みの職員にはロールの付与）・一覧・ロールの削除・無効化 |
| `exam:publish --dir exams/<examId> [--dry-run]`                                        | 課題定義の検証・投入（新しい版を作成。最新版と同じ内容なら作らない。`--dry-run` は検証のみ）   |
| `exam:list`                                                                            | 課題と最新版の一覧（未公開の課題は「（未公開）」）                                             |
| `attempt:issue --email --exam --deadline YYYY-MM-DD [--force]`                         | 受験発行（最新版で発行、期限＝指定日 23:59 JST。当日は `--force` のみ）                        |
| `attempt:extend --attempt --deadline YYYY-MM-DD [--force]`                             | 期限延長（`EXPIRED` からの復帰を含む。当日は `--force` のみ）                                  |
| `attempt:cancel --attempt`                                                             | 取消（未着手・受験中のみ。期限切れ・提出済み以降は不可）                                       |
| `attempt:assign --attempt --grader <email>...`                                         | 採点者割り当て（複数指定可。`EXPIRED` / `CANCELED` は不可）                                    |
| `attempt:list [--status]`                                                              | 受験一覧（進捗・期限・採点状況）                                                               |
| `result:export --exam [--out results.csv]`                                             | 採点結果の CSV 出力（採点者別の問題ごとの段階評価・コメント。§15.8）                           |
| `user:purge --email`                                                                   | 個人データ削除（Cognito・DynamoDB・S3）。候補者のみ・採点済みか取消・期限切れの受験のみ        |
| `admin:add --email [--name]` / `admin:list` / `admin:remove --email` / `admin:disable` | 管理者の権限の付与・削除・一覧・無効化（Phase 2。採点者への付与、または新規登録）              |
| `user:migrate-roles`                                                                   | `role` から `roles` への一括移行（Phase 2。§14.2）                                             |
| `audit:list [--month YYYY-MM] [--action]`                                              | 監査ログの一覧（Phase 2。§14.4）                                                               |
| `web:config`                                                                           | ローカルの SPA 用の設定ファイル（`packages/web/public/config.json`）を生成                     |

- （**Phase 2**）CLI の変更操作はすべて実行者（IAM プリンシパル）・内容を DynamoDB の監査ログ（別テーブル `haccoli-audit`）に残す（§14.4。Step 7 で実装）。確認には `audit:list` を使う（[runbook.md](runbook.md) 2.9）
- 本番操作時は確認プロンプトを出す

---

## 9. 画面設計（概要）

```
/login                     候補者ログイン（メール → パスコード）
/exam                      自分の課題一覧（1件なら自動遷移）
/exam/:attemptId           課題回答画面（問題ナビ〈「1-1」の番号。§16〉 / セクションの見出し / 本文 / 回答欄 / 保存状態 / 期限表示 / 提出）
/exam/:attemptId/done      提出完了

/grader/login              採点者ログイン
/grader                    担当一覧（未採点/下書き/確定）。Step 10-2 から「すべての提出」も（§15.7）
/grader/:attemptId         採点画面（セクションの見出しと「1-1」の番号〈§16〉。左: 問題+回答（記述・選択結果・zip ダウンロードと SHA-256） / 右: 段階評価・コメント。下に採点者全員の評価）
```

- ログイン画面は 2 つに分けるが、内部実装は共通コンポーネント
- ログイン後、`/me` のロールと画面種別が一致しなければ拒否
- Step 12 から、ログインはブラウザの中で共有し、新しいタブでもログインしたまま開ける（§17.8）
- Phase 2 の管理画面（`/admin/*`）は §14.7

---

## 10. 非機能・セキュリティ

| 観点           | 方針                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 通信           | HTTPS のみ。CloudFront で HSTS・CSP 等のセキュリティヘッダ付与                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| API の公開経路 | SPA からは CloudFront の `/api/*` 経由（同一オリジン）。**既知の制約**：API Gateway の既定エンドポイント（execute-api）にも直接到達できる。JWT 必須のため認証の迂回にはならないが、CloudFront 側の WAF・セキュリティヘッダーは効かない。WAF 導入時に、CloudFront が付与する秘密ヘッダーの検証かリージョナル WAF で塞ぐ                                                                                                                                                                                                                     |     |
| 認可           | ロール認可 + リソース所有者チェックをサーバー側で必須化（IDOR 対策）                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 情報分離       | 候補者向けから評価の設定・他者情報を除外。採点者向けから候補者 email を除外（専用 DTO）                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 入力           | 型ごとのサイズ上限、Markdown 表示時の XSS 対策（サニタイズ、`innerHTML` 不使用）                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 提出ファイル   | zip のみ・20MB 上限・マジックナンバー検証、ダウンロードは attachment 指定。採点者には「信頼できないファイルとして扱う」運用を周知。将来 GuardDuty Malware Protection for S3 を検討                                                                                                                                                                                                                                                                                                                                                         |
| データ保護     | DynamoDB 暗号化（既定）・PITR 有効、S3 暗号化・パブリックブロック・OAC                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ログ           | 構造化ログ（操作者 sub・操作・対象 ID）。個人情報・回答本文はログに出さない                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 監視           | **最小構成・prod のみ**：① API 5xx / Lambda エラー（候補者が受験・提出できない障害の検知。Lambda は候補者・採点者の API と管理者 API の 2 つ）② SES バウンス率・苦情率（送信停止による全員ログイン不可の予防）。CloudWatch アラーム → SNS → メール通知（発生時と復旧時）。① は API 5xx と Lambda Errors のそれぞれ 5 分間に 1 件以上、② はバウンス率 4%・苦情率 0.08% 以上（AWS の審査の目安 5%・0.1% の手前）。通知先はデプロイ時に `-c alarmEmail` または `HACCOLI_ALARM_EMAIL` で指定する。dev はアラームなし（CloudWatch Logs で確認） |
| 環境           | `dev` / `prod` の 2 環境。AWS アカウントで分け、スタック名（`Haccoli` / `Haccoli-ci`）・リソース名は環境名を付けずどちらも同じにする。取り違えを防ぐため、デプロイは環境名（`-c env`）とアカウント ID（`HACCOLI_ACCOUNT_ID`）を必須とし、認証情報のアカウントと違えば CDK が拒む。CLI は `-e` とスタックの出力 `EnvName` が違えば止まる                                                                                                                                                                                                    |
| デプロイ       | GitHub Actions（OIDC で AWS ロールを引き受け、アクセスキーは保持しない）。`develop` → dev、`main` → prod。当面は CloudFront 既定ドメインで公開                                                                                                                                                                                                                                                                                                                                                                                             |     |
| 個人情報       | 不採用者データの保持期間を決め、`user:purge` で削除                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

### 10.1 概算コスト（月間候補者数十〜数百名想定）

前提：候補者 100 名・採点者 10 名／月、OTP メール 700 通／月、提出 zip 20MB／人。東京リージョン、1 環境あたり。

| サービス                                    | 月額（USD）                     |
| ------------------------------------------- | ------------------------------- |
| Cognito（Essentials、10,000 MAU まで無料）  | 0                               |
| SES（1,000 通あたり 0.10）                  | 約 0.07                         |
| DynamoDB（オンデマンド・PITR）              | 約 0.06                         |
| S3（提出ファイル）                          | 約 0.05（保持期間に応じて累積） |
| CloudFront / Lambda / EventBridge Scheduler | 0（無料枠内）                   |
| API Gateway HTTP API                        | 約 0.07                         |
| CloudWatch（アラーム 2 種 5 個・Logs）      | 約 0.5                          |
| **合計**                                    | **約 1 USD 未満**               |

- 別途：WAF を付ける場合は月 8〜10 USD、カスタムドメインは Route 53 ホストゾーン月 0.5 USD ＋ドメイン代
- 無料枠はアカウント（または Organization）単位で共有。他システムと同居する場合は Cognito が超過する可能性があるが、110 MAU でも月 1.65 USD 程度
- 候補者が 10 倍（1,000 名／月）でも月 3〜5 USD 程度

---

## 11. 未決事項

### 11.1 確定済み

| #   | 論点                 | 決定                                                                                                               |
| --- | -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| D1  | 受験期限             | 管理者が受験毎に **期限日（日付）** を指定。当日 23:59 JST まで                                                    |
| D2  | 回答形式             | 記述・選択・ソースコード提出（**zip のみ**、20MB 上限）                                                            |
| D3  | 採点者数             | 複数。問題ごとの段階評価を並べて見せる。集計・最終判断はツールの外で行う（§15）                                    |
| D4  | 採点者への候補者情報 | 氏名は表示、メールは非表示                                                                                         |
| D5  | 管理操作             | MVP は CLI スクリプト（管理画面なし）。Phase 2 で管理画面を追加（D8）                                              |
| D6  | メール送信元ドメイン | 別途決定（決定までは dev の SES サンドボックスで開発）                                                             |
| D7  | 期限到来時の扱い     | **未提出（EXPIRED）**。自動提出はしない。保存済み回答は保持                                                        |
| D8  | 管理者ロール         | Cognito の `admin` と管理画面を追加（Phase 2）。IAM で CLI を実行する管理者はスーパー管理者として残す              |
| D9  | 管理者の操作範囲     | 日常の運用すべて。個人データの削除はスーパー管理者のみ                                                             |
| D10 | ロールの兼任         | `grader` と `admin` は兼任できる。`candidate` は兼ねない                                                           |
| D11 | 管理者の権限の付与   | 管理者同士で付与・削除できる（自分自身は外せない）                                                                 |
| D12 | 課題の登録           | 画面で作成・編集（下書き → 公開で新しい版）                                                                        |
| D13 | 監査ログの保存先     | 業務データと別の DynamoDB テーブル（操作と同じトランザクションで書ける。API から削除させない）                     |
| D14 | 評価の共有           | 採点者全員が、提出済みのすべての受験の回答と、確定した全員の評価を見られる（§15.4）                                |
| D15 | ログインの保ち方     | BFF＋Cookie。新しいタブでもログインしたまま。兼任者は 1 回のログインで両方。ログインから 8 時間で再ログイン（§17） |

### 11.2 要確認（実装は仮置きで進行可能）

| #   | 論点                                    | 仮置き                                        |
| --- | --------------------------------------- | --------------------------------------------- |
| Q5  | 候補者 1 人に複数課題を出すことはあるか | モデルは対応済み、UI は一覧から選択           |
| Q6  | 画面のカスタムドメイン                  | ACM で発行（送信元ドメインと合わせて決定）    |
| Q7  | 候補者データの保持期間                  | 選考終了後 N か月で `user:purge`（運用）      |
| Q8  | 管理者の多要素認証                      | メール OTP のみ。必要なら管理者に TOTP を追加 |

---

## 12. リポジトリ構成案

npm workspaces によるモノレポ。

```
haccoli/
├─ packages/
│  ├─ infra/        # AWS CDK（アプリは 1 環境 1 スタック `Haccoli`。Construct: Auth / Data / Storage / Api〈期限処理を含む〉/ Web / Monitoring〈prod のみ〉。CI 用に `Haccoli-ci` スタック）
│  ├─ core/         # ドメインロジック（状態遷移・期限計算・課題定義スキーマ）、DynamoDB リポジトリ
│  ├─ api/          # Lambda ハンドラ（Hono）、期限処理 Lambda
│  ├─ web/          # React + Vite SPA
│  ├─ admin-cli/    # 管理 CLI（core を利用）
│  ├─ shared/       # API の型・zod スキーマ（api / web で共有）
│  └─ e2e/          # dev 環境に対する E2E テスト（Playwright）
├─ exams/           # 課題定義（JSON + Markdown）
└─ docs/
   ├─ design.md
   └─ runbook.md    # 運用手順書
```

- Lint/Format: Biome（devcontainer に導入済み）
- テスト: Vitest（core はユニットテスト中心。DynamoDB・Cognito・S3 は `aws-sdk-client-mock` でモックする）。画面は E2E（Playwright、dev 環境）

---

## 13. 実装ステップ案

| Step | 内容                                                                                                                               | 完了条件                                      |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 0    | AWS アカウント準備、SES（dev はサンドボックス）                                                                                    | 開発開始可能                                  |
| 1    | モノレポ雛形、CDK で Cognito（Email OTP）+ SES + SPA 配信、CLI `candidate:add` / `grader:add`                                      | dev で OTP ログインできる                     |
| 2    | DynamoDB・API 基盤（JWT 認可・ロール/所有者チェック）、`/me`                                                                       | ロール別にログイン画面が振り分く              |
| 3    | 課題定義スキーマ・`exam:publish`・`attempt:issue`、候補者の回答（記述/選択）・途中保存・提出                                       | 候補者が受験〜提出まで完了                    |
| 4    | zip 提出（S3 署名付き URL）、期限処理バッチ（EXPIRED 遷移）・`attempt:extend`                                                      | 期限・全回答形式が動く                        |
| 5    | `attempt:assign`、採点画面（下書き・確定）、`attempt:list` / `result:export`                                                       | 一連の業務フローが通る                        |
| 6    | 監視（最小構成のアラーム 2 種、§10）、送信元ドメイン確定後に prod 構築、運用手順書                                                 | 本番リリース                                  |
| 7    | 管理者ロールの土台：`roles` への移行、`admin` グループ、`admin:add` / `admin:remove`、管理者 API の Lambda と認可、監査ログ（§14） | 管理者が API を呼べ、変更操作が監査ログに残る |
| 8    | 管理画面：利用者・受験・割り当て・採点結果・監査ログ（§14.7）                                                                      | 課題の登録以外を画面で運用できる              |
| 9    | 管理画面：課題の作成・編集（下書き・プレビュー・公開。§14.5）                                                                      | 課題を画面で作成・公開できる                  |
| 10   | 段階評価と評価の共有：課題定義の評価の設定、問題ごとの段階評価、採点者全員での評価の共有（§15）                                    | 採点者全員が、全員の評価を並べて見られる      |
| 11   | セクション：課題の問題を見出し・説明文で分け、「1-1」の番号で示す（§16）                                                           | セクションで課題を作り、全画面で番号がそろう  |
| 12   | BFF＋Cookie のログイン：トークンをサーバー側に置き、Cookie のセッションで認証する（§17）                                           | 新しいタブでもログインしたまま開ける          |

---

## 14. 管理者ロールと管理画面（Phase 2）

MVP は管理操作を CLI に限定していた（§3.1）。本番運用で、AWS の権限を持たない担当者も日常の運用を行えるよう、Cognito の **管理者（`admin`）** と管理画面を追加する。AWS の IAM で CLI を実行する従来の管理者は **スーパー管理者** と呼ぶ。

### 14.1 ロールと操作の範囲

| 操作                                  |        スーパー管理者（CLI）         | 管理者（画面） | 採点者  | 候補者 |
| ------------------------------------- | :----------------------------------: | :------------: | :-----: | :----: |
| 候補者・採点者の登録・無効化          |                  ○                   |       ○        |         |        |
| 管理者の権限の付与・削除              |                  ○                   |    ○（※1）     |         |        |
| 課題の作成・編集・公開                |         ○（`exam:publish`）          |       ○        |         |        |
| 受験の発行・期限延長・取消            |                  ○                   |       ○        |         |        |
| 採点者の割り当て                      |                  ○                   |       ○        |         |        |
| 進み具合・採点結果の閲覧              | ○（`attempt:list`・`result:export`） |       ○        |         |        |
| 回答の閲覧                            |                                      |       ○        | ○（※2） |        |
| 採点結果の CSV 出力（個人情報を含む） |                  ○                   |       ○        |         |        |
| 監査ログの閲覧                        |                  ○                   |       ○        |         |        |
| 個人データの削除（`user:purge`）      |                  ○                   |                |         |        |
| 採点                                  |                                      |                |    ○    |        |
| 受験                                  |                                      |                |         |   ○    |

- ※1 管理者は、採点者・管理者のアカウントに管理者の権限を付与・削除できる。管理者がいなくなるのを防ぐため、画面からは次の操作をできなくする
  - 自分自身の `admin` を外す・自分自身を無効化する
  - **有効な管理者が最後の 1 人のとき**、その人の `admin` を外す・無効化する（管理者同士で互いに外し合っても 0 人にならない）
  - 管理者がいなくなっても、スーパー管理者が CLI で付与できる
- ※2 採点者は、割り当てられた受験の回答を見られる。Step 10-2 からは、提出済み以降のすべての受験の回答と、確定した全員の評価を見られる（§15.4）
- 個人データの削除は元に戻せないため、スーパー管理者のみとする
- 管理者は候補者のメールアドレスを閲覧できる（受験の発行・連絡に必要）。採点者には引き続き見せない

### 14.2 複数ロール

- 1 人が複数のロールを持てる。認めるのは **`grader` と `admin` の組み合わせのみ**。`candidate` は他のロールと兼ねない（社外の候補者に社内の権限を付けない）
- User の `role` を **`roles: Role[]`** に変える（§6.1）。既存データは Step 7 のデプロイ時に **一括で移行** する（スーパー管理者が CLI で実行。`role` → `roles: [role]`）。読み込み側は、移行漏れに備えて `role` しかないアイテムも `[role]` として扱う
- **最後のロールは外せない**。どのロールも持たない有効なユーザー（どの画面にも入れない）を作らないため。利用を止めるときは無効化する。`admin:add` で新規登録した人は `roles: [admin]` になる
- Cognito のグループも複数付与する（`grader` と `admin`）
- `role` から `roles` への変更に合わせて直す箇所
  - core：ロールの判定（`assignGraders` の採点者チェック、`issueAttempt` の候補者チェック、`planPurge` の候補者チェック）、`registerUser`、`listUsers` の絞り込み（`contains(roles, :r)`）
  - API：`AuthUser.role` → `roles`、`requireRole`（含むかで判定）、`/me`
  - web：ロールと画面の対応（`ROLE_ROUTES`）、ログイン後のロールの判定
  - CLI：`candidate:list`・`grader:list` の表示
- `/me` は `roles` を返す。ログイン画面は今と同じく画面ごとに分け（`/login`・`/grader/login`・`/admin/login`）、その画面のロールを持たなければ拒否する。両方を持つ人は、それぞれのログイン画面から入る（Step 12 から、1 回のログインで持っているロールの画面をすべて使える。§17.1）

### 14.3 認可

- API は **トークンの `cognito:groups` と DynamoDB の `roles` の両方** に、そのルートのロールがあるときだけ通す（今の `role` の照合を `roles` に拡張する）
  - 付与：グループはトークンの発行時に入るため、**次にトークンが発行されたとき（ログイン、またはリフレッシュ）から有効**
  - 削除・無効化：DynamoDB を毎回照合するため、**即時に無効**（発行済みのトークンが有効期限内でも通さない）
- 両方がそろわないと通さないため、途中で片方だけ成功しても権限は残らない。そのうえで順序を次のように決める
  - 付与：Cognito（グループ）→ DynamoDB（`roles`）。DynamoDB で失敗したら Cognito を戻す（登録の `registerUser` と同じく、Cognito を先に作り、失敗したら Cognito を戻す）
  - 削除：DynamoDB → Cognito。DynamoDB を先に変えるので、その時点で即時に無効になる。Cognito で失敗しても権限は残らず、再実行でそろえる
- **管理者 API は別の Lambda に分ける**。次の権限は管理者 API の Lambda だけに与え、候補者・採点者の API の Lambda の権限は今のまま（Scan なし。Step 10-2 で GSI2 の Query だけを足す。§15.6）にする
  - Cognito のユーザー管理（`AdminCreateUser`・`AdminAddUserToGroup`・`AdminRemoveUserFromGroup`・`AdminDisableUser` など）
  - DynamoDB の `Scan`（利用者・課題の一覧、採点結果の CSV のための受験の収集、最後の管理者の確認）と GSI2 の `Query`（状態ごとの受験の一覧・ダッシュボード）。一覧の API は、Scan とフィルタで空のページを返さないよう、指定件数に達するか最後まで読み進めてから返す
- HTTP API のルートは `/api/admin/{proxy+}`（管理者 API の Lambda）と `/api/{proxy+}`（候補者・採点者の API の Lambda）の 2 つ。より具体的なルートが優先されるため、`/api/admin/*` だけが管理者 API に届く。管理者 API のアプリには候補者・採点者のルートと `/me` を置かず、候補者・採点者のアプリには `/admin` のルートを置かない
- 監査ログのテーブルには、管理者 API の Lambda に `PutItem`・`UpdateItem`・`Query` だけを与え、削除の権限を与えない（§14.4）。GSI2 の `Query`（状態ごとの受験の一覧・ダッシュボード）は Step 8-2 で追加した
- 提出ファイルは、管理者 API の Lambda に `attempts/*` の `GetObject`（ダウンロード用の署名付き URL の発行）だけを与える。アップロード・削除はさせない
- 候補者・採点者の API から管理者の操作に到達できないことを、ルート単位の認可テストで固定する。テストのルートの一覧を、管理者 API の実際のルートの一覧と照合し、ルートを足したときにテストが漏れないようにする
- 無効化も削除と同じく **DynamoDB → Cognito** の順に行う。DynamoDB を変えた時点で即時に無効になり、Cognito で失敗しても再実行でそろう
- **最後の管理者の保護（§14.1）はトランザクションで原子的に行う。** 管理者（画面）が有効な管理者の `admin` を外す・無効化するときは、対象の更新と、ほかの有効な管理者 1 人の `ConditionCheck`（`admin` を持ち、無効化されていない）を同じトランザクションにする
  - 管理者同士で互いに外し合う 2 つの操作は、どちらも「相手を確かめ、自分の対象を更新する」ため同じ 2 件のアイテムに触れる。DynamoDB のトランザクションは直列化されるので、片方は必ず失敗し、有効な管理者は 0 人にならない
  - ほかの管理者は、事前に一覧（Scan）で探す。確かめた管理者が先に外されていたら、次の管理者で確かめ直し、全員が外されていれば最後の管理者として拒否する。移行前のアイテム（`role` のみ）の管理者も、有効な管理者として確かめる
  - スーパー管理者（CLI）には効かせない（管理者がいなくなっても CLI で付与できる）

### 14.4 監査ログ

Step 7 で実装した（管理画面〈Step 8〉より先。§8 で後続フェーズとしていたもの）。管理者（画面）とスーパー管理者（CLI）の **すべての変更操作** を記録する。

| 項目     | 内容                                                                                                                                                                                                                 |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| テーブル | 業務データと別のテーブル `haccoli-audit`（PITR を有効、prod は削除保護・RETAIN）                                                                                                                                     |
| キー     | PK `AUDIT#<yyyymm>`（JST の年月）、SK `<timestamp>#<uuid>`                                                                                                                                                           |
| 実行者   | 管理者は `sub`・氏名、スーパー管理者は IAM のプリンシパル（`sts:GetCallerIdentity` の ARN）                                                                                                                          |
| 操作     | `user.add`・`user.roles`・`user.disable`・`user.purge`・`user.migrate-roles`・`exam.publish`・`attempt.issue`・`attempt.extend`・`attempt.cancel`・`attempt.assign`・`result.export`（Step 9 で `exam.save` を追加） |
| 対象     | 利用者の `sub`・受験 ID・課題 ID など                                                                                                                                                                                |
| 内容     | 変更の要点（例: 付与したロール、新しい期限）。**回答・採点の本文や、対象者のメールアドレス・氏名は含めない**（対象者は `sub` で記録する。失敗の理由に含まれるメールアドレスは伏せる）                                |

- 記録は `packages/core` の各操作で行い、API と CLI で漏れがないようにする。書き込むタイミングは操作の種類で分ける
  - **DynamoDB だけの操作**（受験の発行・延長・取消・割り当て、課題の保存・公開など）：操作と同じトランザクションで書く。記録できなければ操作も行われない
  - **Cognito・S3 にまたがる操作**（登録・ロールの変更・無効化・個人データの削除）：実行前に `status: STARTED` で書き、終わったら `SUCCEEDED` / `FAILED` に更新する。実行前の書き込みに失敗したら操作しない。最後の更新に失敗した場合は `STARTED` のまま残るので、一覧で「結果不明」と表示し、対象の状態を確かめる
- 登録（`user.add`）は Cognito で作るまで `sub` が決まらないため、対象は成功時に記録する（失敗した登録は対象なし）
- 採点結果の CSV 出力（`result.export`）は読み取りだが、個人情報を含むため、データを渡す前に記録する（記録できなければ出力しない）
- 個人データの削除（`user:purge`）でも、監査ログには削除した事実（対象の `sub`・受験 ID・実行者・日時）が残る。メールアドレス・氏名は残さない
- **業務データと別のテーブルにする**（D13）。シングルテーブル（§6.1）は「一緒に読むデータを同じキーに置く」ための設計で、監査ログは業務データと一緒に読まない。分けることで次の利点がある。DynamoDB のトランザクションは同じアカウント・リージョンのテーブルをまたげるため、操作と同じトランザクションで書く方針は変わらない
  - 利用者の一覧（Scan）・受験の一覧（GSI2 の Query）が監査ログを読まない
  - 管理者 API の Lambda（Step 7-3）に、監査ログのテーブルへの書き込み（`PutItem`・`UpdateItem`）と読み取りだけを与え、削除させない。スーパー管理者（IAM）は削除できるため、CLI からの改ざんは CloudTrail と IAM の運用で防ぐ
  - 保持期間・削除保護を業務データと別に決められる
- 保持期間は当面無期限。件数は年に数千件・数 MB の見込み（管理者の変更操作 1 回につき 1 件）で、保存料金はほぼかからない。必要になれば TTL（例: 5 年）を設定する
- 管理画面に一覧（月ごと・操作の種類で絞り込み）を設ける

### 14.5 課題の作成・編集

- 課題は画面で作成・編集する。編集中の内容は **下書き**（`EXAM#<examId>` / `DRAFT`、楽観ロック用の `version` を持つ）に保存し、「公開」で新しい版（`V#<version>`）を作る。版の考え方は今と同じで、発行済みの受験には影響しない（§5）
- 新しい課題は、下書きを最初に保存したときに `META` も作る（`latestVersion` なし）。課題の一覧（`listExams` は `META` を読む）に、未公開の課題も出すため。未公開の課題には受験を発行できない（`issueAttempt` は公開済みの版がなければ拒否する）
- 公開時の検証は `exam:publish` と同じ（`parseExamDefinition`）。セクション（§16）と問題の追加・削除・並べ替え、回答形式（記述・選択・ファイル）、選択肢、問題ごとの評価の設定（段階数・コメント欄の有無。§15.2）を編集できる。本文は Markdown で、候補者・採点者の画面と同じ表示でプレビューする
- `examId` は作成時に決め、変更できない
- 下書きのアイテムは、定義（編集の途中の内容）・楽観ロック用の `version`・**元にした公開版（`baseVersion`、未公開なら 0）**・保存した管理者と日時を持つ
  - 下書きは、形（項目名・型・長さの上限）だけを確かめて保存する。未入力の問題文・選択肢の不足・qid の重複などは、保存のたびに「公開の前に直すべき点」として返す（公開時と同じ検証。メッセージは日本語、場所は「1-2 の選択肢 1」「セクション 2 の見出し」のように示す。§16.2）
  - 新しい課題は `create` を付けて保存する。既にある課題 ID なら 409
  - **公開は、下書きの `baseVersion` が今の最新版と同じときだけ行う**。下書きを作った後に CLI などで新しい版が公開されていたら、古い版を元にした下書きで上書きしないよう拒否する（最新版の内容を確かめ、下書きを作り直してもらう）
  - `baseVersion` は画面から受け取らず、サーバーが決める（画面の値を使うと、この保護をすり抜けられる）。保存し直すときは前の下書きの値を引き継ぐ。最新版の内容から作り直したときだけ、`rebase` を指定して今の最新版に付け替える
  - 下書きを初めて作るときだけ、画面が編集を始めた公開版（`startedFrom`）を受け取り、それを元にした版にする（省略時は今の最新版。今の最新版より新しい値は 400）。最新版から編集を始めた後、初めて保存する前に新しい版が公開されても、その版を上書きしないため。保護の目的はうっかりの上書きを防ぐことで、作り直し（`rebase`）は管理者が明示的に選べる
  - 管理者 API の Lambda には DeleteItem を与えないため、公開しても下書きは消さない。下書きに公開した版（`publishedVersion`）を記録し、元にした版を公開した版にする。保存し直すと `publishedVersion` は無くなる
  - 公開のときは下書きの `version` も進める。公開の前に読み込んだ画面が保存しても、楽観ロックで失敗し、公開の記録を消さない。続けて保存する画面には、公開後の下書きの版を返す
  - 最新版と同じ内容で公開したときは版を作らないが、下書きに記録するので、`exam.publish`（内容に `unchanged`）を同じトランザクションで残す
  - 受験の発行は課題の `META` を強い整合性で読む（公開の直後に発行しても、公開前の `META` を読んで拒否しない）
  - 下書きの保存は監査ログに `exam.save` として、操作と同じトランザクションで記録する。公開は `exam.publish`（下書きの版を内容に含める）
  - 版のアイテムには、履歴の一覧のために題名（`title`）も持たせる（持たない古い版は、定義の題名を使う）
- 画面で編集するようになった後は、**DynamoDB の最新版を正** とする。リポジトリの `exams/` はサンプルと初期投入用に残す。CLI の `exam:publish` で投入すると、画面で編集した内容を上書きした新しい版になるため、手順書で注意する

### 14.6 API（`/api/admin/*`、group: admin）

| Method | Path                                                     | 説明                                                        |
| ------ | -------------------------------------------------------- | ----------------------------------------------------------- |
| GET    | `/admin/users?role=`                                     | 利用者の一覧                                                |
| POST   | `/admin/users`                                           | 登録（候補者、または採点者・管理者）                        |
| PUT    | `/admin/users/{sub}/roles`                               | 採点者・管理者のロールの付与・削除（自分の `admin` は不可） |
| POST   | `/admin/users/{sub}/disable`                             | 無効化（自分自身は不可）                                    |
| GET    | `/admin/exams`                                           | 課題の一覧（最新版・下書きの有無）                          |
| GET    | `/admin/exams/{examId}`                                  | 最新版・下書き・版の履歴                                    |
| PUT    | `/admin/exams/{examId}/draft`                            | 下書きの保存（作成を含む。楽観ロック）                      |
| POST   | `/admin/exams/{examId}/publish`                          | 下書きを検証して新しい版として公開                          |
| GET    | `/admin/summary`                                         | ダッシュボード（件数・期限が近い受験・未割り当て）          |
| GET    | `/admin/attempts?status=&examId=`                        | 受験の一覧（進み具合）                                      |
| POST   | `/admin/attempts`                                        | 受験の発行                                                  |
| GET    | `/admin/attempts/{attemptId}`                            | 受験の詳細（回答・割り当て・各採点者の採点）                |
| POST   | `/admin/attempts/{attemptId}/extend`                     | 期限の変更                                                  |
| POST   | `/admin/attempts/{attemptId}/cancel`                     | 取消                                                        |
| POST   | `/admin/attempts/{attemptId}/assign`                     | 採点者の割り当て                                            |
| POST   | `/admin/attempts/{attemptId}/answers/{qid}/download-url` | 提出ファイルの署名付き GET 発行                             |
| GET    | `/admin/exams/{examId}/results.csv`                      | 採点結果の CSV（`result:export` と同じ形式）                |
| GET    | `/admin/audit?month=&action=`                            | 監査ログ                                                    |

- 業務ルールは CLI と同じ `packages/core` の関数を使う（例: 期限切れ・取消の受験には割り当てられない）
- 利用者・受験・監査ログの一覧はページングする（課題の一覧は件数が少ないため全件を返す。`attempt:list` は全件取得のため、件数が増えたら API 側で区切る）。`?limit=`（1〜100、既定 50）と `?cursor=`（前のページの `cursor`）で指定し、`{ items, cursor? }` を返す。`cursor` は、指定件数より多く見つかったときだけ返す（次のページは空にならない）。利用者の一覧は Scan の順（登録順ではない）
- `PUT /admin/users/{sub}/roles` は、変更後のロール（`grader`・`admin` の 1 つ以上）を指定する。付与を先に、削除を後に行い、それぞれ監査ログに記録する。`admin` を外す指定なら、自分自身・最後の管理者のチェックを付与の前に済ませる（削除で拒否されるのに付与だけが残らないようにする）。候補者のロールは変えられない
- `GET /admin/audit` の `month` は `YYYY-MM`（省略時は今月、JST）
- 受験の一覧は GSI2（PK は状態、ソートキーは期限）を状態ごとに Query し、続けて 1 つの一覧にする（Scan しない）。並びは状態ごとのまとまりで、回答中 → 未着手（それぞれ期限が近い順）→ 提出済み → 採点中 → 採点完了 → 期限切れ → 取消（それぞれ期限が新しい順）。状態をまたいで期限順に混ぜることはしない（期限切れは、バッチ前の回答中 → バッチ前の未着手 → バッチ後の順）
  - `status` は表示上の状態（`effectiveStatus`）。期限処理バッチ（1 時間毎）の前でも、期限を過ぎた未着手・回答中は期限切れに入れ、未着手・回答中には入れない（GSI2 を期限で区切って読む）
  - `cursor` には読み込み元（状態）・最後のアイテムのキーと、1 ページ目を読んだ時刻を入れる。続きのページも同じ時刻で区切り、ページの途中で期限を迎えた受験が重複・欠落しないようにする。別の状態・区切りの外側のキーを指すカーソルは 400
- 受験の発行・期限の変更の期限日は、画面からは翌日以降に限る（当日を期限にするのは CLI の `--force` のみ）。その他の業務ルール・監査ログは CLI と同じ core の関数で行う
- `GET /admin/summary` は、状態ごとの件数（GSI2 の `COUNT`）、期限が 3 日以内の未着手・回答中、採点者を一度も割り当てていない提出済みの受験を返す。割り当て数（`assignmentCount`）を持たない受験は、割り当てのアイテム（`ASSIGN#`）の有無で確かめる（割り当て数を導入する前に割り当てた既存データがあるため）。一覧はそれぞれ最大 20 件と総数
- 実装の段階：利用者（一覧・登録・ロール・無効化）と監査ログは Step 7-3、受験・採点結果・課題の閲覧は Step 8、課題の下書き・公開は Step 9

### 14.7 画面

```
/admin/login               管理者ログイン（メール → パスコード）
/admin                     ダッシュボード（状態ごとの受験数、期限が近い受験、採点者が未割り当ての提出）
/admin/users               利用者の一覧・登録・ロールの付与と削除・無効化
/admin/exams               課題の一覧・新規作成
/admin/exams/:examId       課題の編集（下書き保存・プレビュー・公開・版の履歴）
/admin/attempts            受験の一覧（絞り込み）・発行
/admin/attempts/:attemptId 受験の詳細（回答・採点の閲覧、期限変更・取消・採点者の割り当て。セクションの見出しと「1-1」の番号〈§16〉）
/admin/results             採点結果の CSV 出力
/admin/audit               監査ログ
```

- 実装の段階：ログイン・利用者・監査ログは Step 8-1。受験（一覧・発行・詳細・延長・取消・割り当て）とダッシュボードは Step 8-2、採点結果の CSV は Step 8-3、課題の編集は Step 9
- 課題の編集（Step 9）
  - 下書きがあれば下書きから、無ければ最新版から編集を始める。下書きは「下書きを保存」で保存し（自動保存はしない）、保存のたびに公開の前に直すべき点を表示する。公開は、保存していない変更が無く、直すべき点が無いときだけできる
  - 下書きの形の上限（最大文字数・最大サイズ・評価の段階数、選択肢 50 個・セクション 20 個・問題は全体で 100 問など）を超える値は、サーバーが下書き全体を拒否し項目を返さないため、保存の前に画面で確かめて項目を示す
  - 保存・公開の後は詳細を読み直し、新しい版の公開（作り直しの警告）を表示に反映する
  - プレビューは、候補者の画面と同じ部品（回答はできない）で表示し、問題ごとの評価の設定（段階数・コメント欄の有無）を並べる。記述問題の「編集」のタブ、ファイル提出の選択欄（押せない）とサイズの上限・注意書き、問題ごとの保存状態（「未回答」）も候補者と同じに出す
  - 元にした版より新しい版が公開されていたら知らせ、「最新版から作り直す」（`rebase`）で下書きを最新版の内容に置き換える
  - 保存していない変更があるときに画面を離れようとしたら確かめる（ブラウザを閉じる・再読み込みと、画面内のリンク）
  - E2E は実行ごとに `e2e-exam-…` の課題を作り、終了時にスーパー管理者の権限（IAM）で削除する（管理者 API には課題を消す手段がない）
- 管理画面の受験の状態の表示は、提出後の採点の進み具合を区別する（提出済み・採点中・採点完了）。候補者の画面では、どれも「提出済み」と表示する
- 受験の一覧の絞り込み（状態・課題）は URL のクエリに残す。ダッシュボードの件数から、その状態の一覧へ移れるようにする
- 受験の詳細では、その状態でできない操作（期限の変更・取消・割り当て）を出さない。操作の後は、応答の受験をすぐ表示に反映し、詳細を読み直す
- 取消・無効化・権限の削除など元に戻せない操作は、確認ダイアログを出す（権限の付与は確認しない。付与は次のログインから有効になる）
- 監査ログの対象は `sub` で記録している（§14.4）。画面では、利用者の一覧から氏名を引いて添える（個人データを削除した利用者は `sub` のまま）
- CSV の出力は個人情報を含むため、出力時に注意を表示し、監査ログに残す
  - CSV の組み立て（列・式の無害化・BOM・CRLF）は core の `resultsCsv` にまとめ、CLI の `result:export` と管理者 API で同じ形式にする
  - CLI・API とも core の `exportResultsCsv` で、集める → CSV にする → 上限を確かめる → 監査ログに記録する → 渡す、の順に行う（記録できなければ渡さない）。存在しない課題・上限を超えて渡さない場合は、出力を記録しない
  - API には上限を設ける。Lambda の時間（25 秒）に収めるため受験は 1,000 件まで（受験ごとのデータを読む前に確かめる）、応答（HTTP API）は 6 MB までのため、base64 にした CSV で 5 MB（CSV で約 3.7 MB）まで。超えたら 413（`TOO_LARGE`）にし、CLI で出力してもらう。受験ごとのデータは、同時に 10 件ずつ並列に読む
  - 認証ヘッダーが必要なため、画面はリンクではなく、取得した内容（Blob。BOM を残す）を保存させる
  - Lambda のアダプター（`hono/aws-lambda`）は、テキストの応答を読み直すときに先頭の BOM を取り除く。CSV はバイナリ（base64）として返し、BOM を残す（`adminLambdaOptions`）

### 14.8 実装の段階

1. **Step 7（管理者ロールの土台）**：`roles` への移行、Cognito の `admin` グループ、CLI の `admin:add` / `admin:remove`、管理者 API の Lambda と認可、監査ログ（CLI の変更操作を含む）
2. **Step 8（管理画面：日常の運用）**：利用者・受験・割り当て・採点結果・監査ログの画面
3. **Step 9（管理画面：課題の作成・編集）**：下書き・プレビュー・公開
4. **Step 10（段階評価と評価の共有）**：§15.10

Step 7 だけでも、CLI の操作に監査ログが付く。Step 8 までで、課題の登録以外は画面で運用できる（課題は Step 9 まで CLI の `exam:publish`）。

---

## 15. 段階評価と評価の共有（Step 10）

複数の採点者がいるときの集計ルール（D3）を、次のように決めた。

### 15.1 方針

- 採点の基準は設けない。課題定義から、配点・選択式の正解・採点基準（`rubric`）をなくす
- 採点者は、問題ごとに **段階評価** を付ける。出題者（管理者）は、問題ごとに「3 段階か 5 段階か」と「自由記述のコメント欄を出すか」を設定する
- 総評（受験全体への自由記述）は今どおり残す
- **最終的な評価はツールでは決めない。** 採点者全員の評価を並べて見せ、最終判断はツールの外で行う。点数の合計・平均などの集計もしない
- 採点者（`grader`）は全員、提出済みのすべての受験について、回答（提出ファイルを含む）と、確定した全員の評価を見られる。割り当てられていない採点者も含む（D14）
- **評価は確定した時点で、採点者全員に見える。** 割り当てられた採点者が、自分の評価を付ける前に見ることも許す
  - ほかの人の評価に引きずられる懸念はあるが、採点に不慣れな人がほかの人の評価を参考にできるよう、現時点では許す。評価の独立性を守る仕組み（自分の確定まで隠すなど）は、必要になったら別途検討する
  - 同じ理由で、ほかの人の評価を見た採点者を、後からその受験に割り当てることも止めない

### 15.2 課題定義

- 問題から `rubric` を削除し、評価の設定 `evaluation` を持たせる

  | 項目      | 値               | 意味                             |
  | --------- | ---------------- | -------------------------------- |
  | `scale`   | `3` または `5`   | 段階数。評価は 1〜`scale` の整数 |
  | `comment` | `true` / `false` | 採点者のコメント欄を出すか       |

- `evaluation` を省略したときは `{ "scale": 3, "comment": true }` とする。画面で問題を追加したときの初期値も同じ（v1.3 で 5 段階から 3 段階に変えた。exam.json で省略していた課題は、次に投入した版から 3 段階になる）
- 保存済みの古い版・下書き（評価の設定が無い）を読むときは、v1.3 の後も 5 段階・コメントありで補う（§15.9。付けた評価の意味を変えない）
- 評価は **大きいほど良い**。画面では「1」〜「5」のように数字で示し、段階に名前は付けない
- 選択式も、採点者が選択結果を見て評価する（自動採点はしない）
- `rubric` を含む課題定義は、公開（`exam:publish`・画面）で拒否する（項目を厳密に確かめる今の検証のまま）
- 候補者向け API の問題には `evaluation` を含めない（今どおり、候補者に返す項目を選んで組み立てる）

### 15.3 段階評価（Grade）

- Grade の `items` は `{ qid: { level?, comment? } }`。総評（`overallComment`）・楽観ロック・確定は今どおり
- 保存のときに確かめる（違えば 400。メッセージは問題を示す）
  - `level` は、その問題の 1〜`scale` の整数
  - `comment` は、その問題の `comment` が `true` のときだけ受け付ける
  - 課題に無い問題（`qid`）は拒否する（今どおり）
- **確定は、すべての問題に `level` が付いているときだけ** できる（未評価の問題を示して 400）。コメント・総評は任意
- 確定後は変更できない（今どおり）
- 評価できるのは、割り当てられた採点者だけ。割り当てられていない採点者は見るだけ
- 受験の状態（`GRADING`・`GRADED`）の決め方は今どおり（割り当てられた採点者の保存・確定で決まる）

### 15.4 評価の共有

- 採点者は、提出済み以降（`SUBMITTED`・`GRADING`・`GRADED`）の **すべての受験** を見られる。未着手・回答中・期限切れ・取消の受験は見せない
- 見られるもの：課題（問題文・評価の設定）、回答、提出ファイル（ダウンロード）、採点者全員の評価
- 候補者のメールアドレスは今どおり返さない（氏名のみ）。採点者も氏名だけを返す
- ほかの採点者の評価
  - **確定した評価だけ** を見せる。確定していない採点者は、氏名と状態（未採点・下書き）だけを見せる（下書きは途中のため）
  - 割り当ての有無、自分の評価の状態（未採点・下書き・確定）を問わず、採点者全員が見られる（§15.1）
  - 見せてよいかはサーバーが判定し、見せない間は API の応答に含めない（画面で隠すだけにしない）
- 管理者（受験の詳細）は今どおり、下書きを含む全員の評価を、確定・下書きの別を添えて見られる。採点者と管理者を兼ねる人も、管理画面からは下書きを含めて見られる（管理者として全体を見る立場のため）
- 無効化された採点者は、今どおり即時に拒否する（§14.3）

### 15.5 API（採点者）

| Method | Path                                                      | 変更                                                                                                                                                                                                                                                        |
| ------ | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/grader/attempts?status=&cursor=`                        | **新設**。提出済み以降のすべての受験の一覧（受験 ID・課題名・候補者の氏名・状態・提出日時・自分が割り当てられているか）。状態ごとに GSI2 を Query する。自分が割り当てられているかは、ページに出た受験の割り当て（`ASSIGN#<sub>`）を GetItem で読んで添える |
| GET    | `/grader/attempts/{attemptId}`                            | 割り当てが無くても返す。自分の割り当て（無ければ無し）・自分の評価・ほかの採点者の評価（§15.4 で見せてよいときだけ）を返す                                                                                                                                  |
| POST   | `/grader/attempts/{attemptId}/answers/{qid}/download-url` | 割り当てが無くても発行する                                                                                                                                                                                                                                  |
| PUT    | `/grader/attempts/{attemptId}/grade`                      | 今どおり割り当てられた採点者だけ。段階評価の検証（§15.3）                                                                                                                                                                                                   |
| POST   | `/grader/attempts/{attemptId}/grade/finalize`             | 今どおり割り当てられた採点者だけ。すべての問題の評価を求める（§15.3）                                                                                                                                                                                       |

- 受験の詳細は、受験・回答・割り当て・評価を今どおり 1 回の Query（同じ PK）で読み、割り当ての有無もそこで判定する
- 一覧は、状態を指定しなければ 3 つの状態を順に読み、管理者 API の一覧と同じく、指定件数に達するか最後まで読み進めてから返す

### 15.6 認可・権限

- 採点者の API の Lambda に、GSI2 の `Query` を与える（状態ごとの受験の一覧のため）。`Scan` は今どおり与えない
- 採点者が読める範囲が、割り当てられた受験から、提出済みのすべての受験に広がる。候補者の回答・提出ファイルを見られる人が増えるため、採点者のロールは評価に関わる人だけに付ける（手順書に書く）
- 採点者の閲覧（受験の詳細・提出ファイル）は、今どおり監査ログに残さない

### 15.7 画面

- `/grader`：「担当」（今の担当一覧）と「すべての提出」（状態で絞り込み）のタブ。「すべての提出」では、自分が割り当てられている受験に印を付ける
- `/grader/:attemptId`
  - 割り当てられた採点者：問題ごとに回答と評価欄（1〜`scale` の選択。`comment` が `true` ならコメント欄）、総評。確定の前に、未評価の問題を示す
  - 割り当てられていない採点者：評価欄を出さず、回答と全員の評価だけを見せる
  - 採点者全員の評価：採点者ごとに、問題ごとの評価・コメントと総評を並べる（確定していない採点者は状態だけ）。割り当てられた採点者にも、自分の評価の状態を問わず表示する
- 管理画面の課題の編集：問題ごとに「評価の段階（3・5）」「コメント欄を出す」を設定する。配点・正解・採点基準の欄はなくす
- 管理画面の受験の詳細：問題ごとの評価・コメントを採点者ごとに並べる（点数の合計はなくす）

### 15.8 採点結果の CSV

- 受験 × 採点者ごとに 1 行（今どおり）。`totalScore` の列はなくす
- 問題ごとの列は `<qid>_level`・`<qid>_scale`・`<qid>_comment`（例：`q1_level`・`q1_scale`・`q1_comment`）。`<qid>_scale` には、その受験の版での段階数（3 または 5）を出す。1 つの CSV に段階数の違う版が混ざっても、値の意味が分かるようにするため
- コメント欄の無い問題（どの版でも `comment` が `false`）は、コメントの列を出さない

### 15.9 移行

- prod は構築前のため、移行はしない
- dev の既存データ（`rubric` を持つ版・下書き、`score` を持つ採点）はそのまま残す。読み出しでは `rubric` と `score` を無視し、`evaluation` の無い問題は 5 段階・コメントありとして扱う（Step 10-1 のときの省略時の設定。v1.3 で初期値を 3 段階に変えても、保存済みのデータにはさかのぼらない）
  - 課題の編集を始めるとき（最新版から・下書きから・`rebase`）は、サーバーが `rubric` を取り除き、`evaluation` の無い問題には省略時の設定を入れて返す。古い版・下書きから始めても、保存・公開で拒否されないようにするため
  - `score` だけを持つ確定済みの採点（Step 10 より前の採点）は、評価の無い確定済みの採点として表示する（画面では「Step 10 より前の採点（評価なし）」、CSV の評価の列は空）。dev の受験は確認用のため、付け直しはしない
  - `score` を持つ未確定の採点（下書き）は、点数を引き継がない。採点画面で、点数は引き継がれず保存すると消えることを示し、段階評価を付け直してもらう（保存で段階評価の形に置き換わる）
- リポジトリのサンプル（`exams/sample-2026`）は `evaluation` に書き換え、採点基準のファイル（`rubrics/`）を削除する

### 15.10 実装の段階（Step 10）

1. **Step 10-1（課題定義と段階評価）**：課題定義のスキーマ（`rubric` の削除・`evaluation` の追加）、CLI の `exam:publish` とサンプル、管理画面の課題の編集・プレビュー、評価の保存・確定の検証、採点画面、管理画面の受験の詳細、CSV
2. **Step 10-2（評価の共有）**：採点者の受験の一覧（GSI2）、受験の詳細・提出ファイルの閲覧の範囲の拡大、ほかの採点者の評価の表示、採点者の画面のタブ

課題定義と段階評価は、同じ段階で入れる（別々に入れると、その間に付けた点数が、段階評価に変えたときに評価の無い確定済みの採点として残り、付け直せないため）。

---

## 16. セクション（Step 11）

課題の問題をセクション（例：「1. 基本問題」「2. 応用問題」）に分け、問題を「1-1」の番号で示す。

### 16.1 方針

- セクションは、**見出し**（必須）と、**説明文**（任意。Markdown）を持つ
- **すべての問題を、どれかのセクションに入れる。** セクションの無い課題は作らない
- 問題の番号は「<セクションの番号>-<セクションの中の番号>」（例：「1-1」「1-2」「2-1」）。「問」は付けない
- セクションの見出しは「1. 基本問題」の形で示す
- 番号は課題定義の並びから決め、保存しない（並べ替えれば番号も変わる）。問題を識別するのは今どおり `qid` で、回答・評価・CSV は `qid` で結び付ける

### 16.2 課題定義

- 課題定義の問題を、`sections[]` の中に入れる（`questions` は課題定義の直下に置かない）

  | 項目                     | 値                                                                       |
  | ------------------------ | ------------------------------------------------------------------------ |
  | `sections[].title`       | 見出し（1〜200 文字）                                                    |
  | `sections[].body`        | 説明文（任意。Markdown。100,000 文字まで。exam.json ではファイルを指す） |
  | `sections[].questions[]` | 問題（今の問題と同じ形。1 問以上）                                       |

- 公開時の検証
  - セクションは 1〜20 個。どのセクションにも 1 問以上
  - 問題は全体で 100 問まで。`qid` は、セクションをまたいで課題全体で重ならない
  - 未知の項目は拒否する（今どおり厳密に確かめる）
- 問題を順に並べた一覧（セクションの順、その中の順）が要る処理（採点・評価の検証・回答の保存・CSV・未評価の問題）は、共通の関数（`questionsOf`）で平らにして使う。番号も共通の関数（`questionLabels`）で決める
- 候補者向け API には、セクションの見出し・説明文を返す（課題の一部のため）。開始前は、今どおり問題を返さず、セクションも返さない
- 下書き（§14.5）も同じ形にする。形の上限はセクション 20 個・問題は全体で 100 問・見出し 200 文字・説明文 100,000 文字（超えたら下書き全体を拒否するため、画面で先に確かめる）。見出しの未入力、問題の無いセクション、セクションが 0 個は「公開の前に直すべき点」として返す（場所は「セクション 2 の見出し」「1-3 の問題文」のように示す）
- 新しい課題の下書きは、見出しが空のセクション 1 つと、その中の問題 1 つから始める

### 16.3 画面

- 番号と見出しは、候補者・採点者・管理者のすべての画面でそろえる
  - 候補者の回答画面：セクションの見出し・説明文を、その最初の問題の前に出す。問題のナビゲーション・未回答の警告は「1-1」で示す
  - 採点画面・管理画面の受験の詳細：セクションの見出しを出し、問題・評価の欄・ほかの採点者の評価は「1-1」で示す（例：「1-1 の評価」）
- 課題の編集（§14.7）
  - セクションごとに、見出し・説明文と、その中の問題を編集する
  - 「セクションを追加」で末尾に足す。セクションの並べ替え（上へ・下へ）ができる
  - セクションの削除は、中に問題が無いときだけできる（問題は先に、ほかのセクションへ動かすか削除する）。最後の 1 つは削除できない
  - 問題の「上へ・下へ」は、セクションの境目をまたいで動かせる（先頭の問題を「上へ」で前のセクションの末尾へ）
  - 「問題を追加」は、そのセクションの末尾に足す
  - プレビューは候補者の画面と同じ見出し・番号で出す

### 16.4 CLI・CSV

- exam.json は `sections[]` の形にする（§5 の例）。セクションの説明文は、問題文と同じく課題ディレクトリ内のファイルを指す。直下に `questions` を置いた exam.json は拒否する
- 採点結果の CSV の列は今どおり `qid` で並べる（§15.8）。番号は並べ替えで変わるため、列名には使わない

### 16.5 移行

- prod は構築前のため、移行はしない
- dev の既存の版・下書き（直下に `questions` を持つもの）は、**版と下書きを読み出す関数**（`getExamVersion`・下書きの読み出し。§15.9 で rubric を取り除くのと同じ関数）で、見出し「問題」のセクション 1 つにまとめる。受験の表示・回答の保存・評価・CSV・編集の開始など、課題定義を使うすべての処理はこの関数を通るため、古い版で発行済みの受験も同じ形で扱える
  - `questionsOf`・`questionLabels` は今の形（`sections[]`）だけを受け取る。古い形を直接渡さないよう、変換は読み出しの 1 か所にまとめる
  - 編集を始めると、そのセクションに入った状態になる
  - 古い版の問題文に、本文として書いた番号の見出し（例：「## 問 1（記述）」）が残っていても、書き換えずにそのまま出す（画面の「1-1」と並ぶ。dev の確認用のデータのため）
- リポジトリのサンプル（`exams/sample-2026`）はセクションに分ける

### 16.6 実装の段階（Step 11）

1. **Step 11-1（セクション）**：課題定義・下書きのスキーマと検証、古い形の読み出し、`questionsOf`・`questionLabels`、CLI とサンプル、候補者・採点者・管理者の画面の番号と見出し、課題の編集、E2E

課題定義の形と画面の番号は同時に変わるため、1 つの段階で入れる。API の応答の形（`questions` → `sections`）も変わるため、デプロイの前から開いていた画面は、デプロイの後に読み込み直してもらう（古い画面と新しい API を両方の形でつなぐ移行の仕組みは作らない。prod は構築前のため）。

---

## 17. BFF と Cookie によるログイン（Step 12）

ログインのトークン（Cognito）を画面（sessionStorage）に置くのをやめ、サーバー側だけが持つ。画面には、HttpOnly の Cookie でセッション ID だけを渡す（BFF〈Backend for Frontend〉方式。IETF「OAuth 2.0 for Browser-Based Applications」が最も安全なものとして勧める形）。

### 17.1 方針

- **トークンを画面に置かない。** XSS が起きても、トークンやセッション ID を JavaScript から読めない（HttpOnly）
- **ブラウザの中でログインを共有する。** 新しいタブでも、ログインしたまま画面を開ける（今は、タブごとにログインし直している）
- **1 回のログインで、持っているロールの画面をすべて使える。** 採点者と管理者を兼ねる人は、どちらのログイン画面から入っても、採点の画面と管理の画面の両方を使える（§14.2 の「画面ごとにログイン」をやめる）。候補者は他のロールを兼ねない（今どおり）
- **ログインから 8 時間で、必ず再ログインにする**（サーバー側で守る）。操作の有無で延ばしたり縮めたりはしない（今と同じ上限。放置による短い打ち切りは設けない）
- Cookie はブラウザを閉じたら消えるもの（セッション Cookie）にする。ただし、ブラウザの「前回開いていたページを開く」設定では残ることがあるため、「ブラウザを閉じたら必ず再ログイン」は保証しない（v1.5 で要件を「ログインから 8 時間で再ログイン」に改めた。§4.2 の Refresh Token の行にも書いた）
- 利用者・パスコードのメール・ロール（グループ）は、今どおり Cognito で管理する（認証は自前で実装しない。§3.1）。変えるのは「誰が Cognito と話し、何を画面に渡すか」だけ
- 管理 CLI（スーパー管理者）は、今どおり IAM で動き、影響を受けない

### 17.2 ログインの流れ

```mermaid
sequenceDiagram
  actor U as 利用者
  participant W as SPA
  participant A as API（Lambda）
  participant C as Cognito
  participant S as SES
  participant D as DynamoDB

  U->>W: メールアドレス入力
  W->>A: POST /api/auth/start { email }
  A->>C: InitiateAuth(USER_AUTH, USERNAME=email, PREFERRED_CHALLENGE=EMAIL_OTP)
  C->>S: OTP 送信
  S-->>U: パスコードメール
  C-->>A: Challenge=EMAIL_OTP, Session
  A-->>W: { challenge }（Cognito の Session。パスコードが無ければ使えない）
  U->>W: パスコード入力
  W->>A: POST /api/auth/verify { email, code, challenge, screen }
  A->>C: RespondToAuthChallenge(EMAIL_OTP_CODE, Session)
  C-->>A: ID / Access / Refresh Token
  A->>D: 利用者（有効か・roles）を確かめ、セッションを保存
  A->>C: RevokeToken（リフレッシュトークンを失効。以後は使わない）
  A-->>W: Set-Cookie（セッション ID）＋ /me と同じ内容
```

- `POST /api/auth/start`：メールアドレス（小文字に正規化）で `InitiateAuth` を呼び、Cognito の `Session`（チャレンジ）を返す。未登録のメールアドレスでも同じ応答にする（Cognito のユーザー存在エラー防止に合わせる。§4.2）
- `POST /api/auth/verify`：パスコードで `RespondToAuthChallenge` を呼ぶ。成功したら
  1. ID トークンを検証し（署名・発行者・`aud`〈クライアント ID〉・`token_use=id`。`aws-jwt-verify`）、`sub` と `cognito:groups` を取る
  2. DynamoDB の利用者を読み、無効化されていないこと、`screen`（ログインした画面のロール）が「グループと `roles` の両方にあるロール」（§14.3）に入っていることを確かめる。そろわなければセッションを作らず 403（今の「ロールとログイン画面が合わなければ拒否」と同じ）
  3. 要求に Cookie のセッションが付いていれば、そのセッションを消す（同じブラウザでログインし直したとき、前のセッションをサーバー側に残さない）。そのうえで新しいセッションを作り（§17.3）、`Set-Cookie` で返す。応答の本文は `/me` と同じ（`sub`・氏名・`roles`）
  4. Cognito のリフレッシュトークンをすぐに失効させる（`RevokeToken`）。トークンはサーバー側でも保存しない（ログインの本人確認にだけ使う）。8 時間の上限はセッションで守る
- パスコードの誤り・期限切れは、今どおり Cognito の応答をそのまま画面の文言にする（再送・入力のやり直し）
- ログインの API（`/api/auth/*`）は認証の前に通す（Cookie を求めない）。候補者・採点者の API の Lambda に置く（`/me` と同じ）。`InitiateAuth`・`RespondToAuthChallenge`・`RevokeToken` は公開クライアントの API のため、IAM の権限は足さない
- 試行の制限は、今どおり Cognito のレート制限と API 全体の上限（§4.2）。Cognito への呼び出しが Lambda からになるため、送信元 IP ごとの制限は WAF のレートベースルール（CloudFront。prod で検討）で行う
- ログインの API は Cookie なしで通るため、API Gateway の既定エンドポイント（execute-api）に直接送られると、CloudFront の WAF を通らずに呼べる。そこで Step 12-1 で、**CloudFront を通った要求だけを受け付ける**ようにする（§17.4）

### 17.3 セッション

- 業務データのテーブル（`haccoli`）に置く

  | 項目        | 値                                                                                    |
  | ----------- | ------------------------------------------------------------------------------------- |
  | `PK` / `SK` | `SESSION#<セッション ID の SHA-256>` / `SESSION`                                      |
  | `sub`       | 利用者                                                                                |
  | `groups`    | ログイン時の ID トークンの `cognito:groups`（§14.3 の「グループ」）                   |
  | `loginAt`   | ログインした時刻                                                                      |
  | `expiresAt` | `loginAt` ＋ 8 時間。これを過ぎたセッションは使わない                                 |
  | `ttl`       | `expiresAt`（エポック秒）。DynamoDB の TTL で自動で消す（消えるのは遅れることがある） |

- セッション ID は 32 バイトの乱数（base64url）。テーブルには SHA-256 だけを保存する（テーブルを読まれても Cookie を作れない）
- テーブルに TTL（属性 `ttl`）を有効にする。今のアイテムは `ttl` を持たないため、影響しない
- ロールの付与・削除の効き方は今と同じにする（§14.3）
  - 付与：グループはログイン時に読むため、**次にログインしたときから**有効（今の「次にトークンが発行されたときから」に当たる）
  - 削除・無効化：DynamoDB の `roles`・`disabled` を毎回確かめるため、**即時に無効**
- 同じ人が複数のブラウザでログインしたときは、それぞれ別のセッションになる（ほかのセッションは消さない）
- 管理者 API の `Scan`（利用者・課題の一覧、採点結果の CSV、最後の管理者の確認）は、`PK`・`SK` の形で絞っており、セッションのアイテムは結果に混ざらない（実装で、各 Scan のフィルタがセッションを除くことを確かめ、足りなければ絞り込みを足す）。ただし Scan で読む量はセッションの分だけ増える（TTL で消えるまでの、8 時間＋削除の遅れの分）

### 17.4 Cookie

- `__Host-haccoli_session=<セッション ID>; Path=/; Secure; HttpOnly; SameSite=Strict`
  - `Max-Age`・`Expires` を付けない（ブラウザを閉じたら消える）
  - `__Host-` を付け、`Domain` を付けない（今のドメインだけに送る。CloudFront の既定ドメイン `*.cloudfront.net` は Public Suffix List に載っており、ほかの配信には送られない）
- API は CloudFront の `/api/*` から同じオリジンで呼んでいるため、Cookie はそのまま付く（CORS は今どおり不要）。CloudFront の `/api/*` は、今どおりすべてのビューアーのヘッダー（Cookie を含む）を転送し、キャッシュしない
- **CloudFront を通った要求だけを受け付ける。** CloudFront の `/api/*` のオリジンに秘密のヘッダー（`X-Haccoli-Origin`。値は CDK が Secrets Manager で 1 度だけ作る乱数で、デプロイのたびには変わらない）を付け、2 つの API の Lambda は、最初のミドルウェアでこのヘッダーを確かめる（無い・違えば 403）。ログインの API も含む
  - CloudFront のオリジンは execute-api のドメインのため、既定エンドポイントは無効にできない（`disableExecuteApiEndpoint` は使えない）。秘密のヘッダーで塞ぐ
  - これで §10 の既知の制約（execute-api に直接到達でき、CloudFront の WAF・セキュリティヘッダーが効かない）も解消する
  - 値は Lambda の環境変数と CloudFront のオリジンの設定に入る（CloudFormation のテンプレートにも値が載るが、読めるのは AWS の権限を持つ人だけで、その人は API を直接呼べる。リポジトリ・GitHub には置かない）。値を替えるときは、シークレットを作り直し、両方を同じデプロイで替える

### 17.5 API の認証・認可

- API Gateway の JWT オーソライザーをやめ、Lambda のミドルウェア（`authenticate`）で Cookie を確かめる。認可の Lambda は足さない（候補者・採点者の API と管理者 API の 2 つの Lambda が、同じミドルウェアを使う）
- `authenticate` が確かめること
  1. Cookie のセッション ID の SHA-256 でセッションを読む（`GetItem`）。無い・`expiresAt` を過ぎていれば 401
  2. 利用者を読み、無効化されていれば、セッションを消して 401（`ACCOUNT_UNAVAILABLE`。§17.8）
  3. ロールは「セッションの `groups` と DynamoDB の `roles` の両方にあるもの」（今のトークンのグループをセッションの `groups` に置き換える。§14.3）。1 つも無ければ、セッションを消して 401（`ACCOUNT_UNAVAILABLE`）
- 1 回の呼び出しで読むのは、セッションと利用者の 2 件（今は利用者の 1 件）
- ルート単位の認可（`requireRole`）・リソース単位の認可（§4.3）は今どおり
- ログアウトしたセッションは、その時点で使えなくなる（今は、ログアウト後もアクセストークンが最長 60 分 API に通る。§4.2）

### 17.6 CSRF の対策

- Cookie は `SameSite=Strict` のため、ほかのサイトから送られた要求には付かない
- 加えて、`GET`・`HEAD` 以外の要求には、**ログインの API（`/api/auth/*`）を含めてすべて**、独自のヘッダー `X-Haccoli-Request: 1` を求める（無ければ 403）。ログインの API にも求めるのは、ほかのサイトから攻撃者のパスコードで被害者のブラウザにログインさせる攻撃（ログイン CSRF）を防ぐため（`SameSite` は Cookie を送るのを止めるが、応答の `Set-Cookie` の保存は止めない）。独自のヘッダーは、ほかのオリジンからは CORS の事前確認なしには付けられず、API は CORS を許していないため送れない
- `GET` で状態を変える API は作らない（今も無い。ダウンロード用の署名付き URL の発行は読み取り）

### 17.7 ログアウト

- `POST /api/auth/logout`：セッションを消し、Cookie を消す（`Max-Age=0`）。セッションが無くても成功を返す
- 利用者の無効化（`*:disable`・管理画面）は、今どおり DynamoDB の `disabled` で即時に拒否する（セッションは TTL で消える）

### 17.8 画面

- トークンを扱う処理（`session.ts` のトークン、`cognito.ts`、`tokenFlow.ts`、トークンの更新）をやめる。画面は Cognito を直接呼ばない
- 起動時に `GET /api/me` を呼び、200 ならログイン中（`roles` を持つ）、401 なら未ログイン
- 利用者が無効化された・ロールがすべて外れたときは、`authenticate` がそのセッションを消して 401 を返す（コード `ACCOUNT_UNAVAILABLE`。期限切れ・ログアウトは `UNAUTHORIZED`）。画面はどちらも未ログインとして扱い、ログイン画面へ移る。`ACCOUNT_UNAVAILABLE` のときは「このアカウントは使えません。管理者に確認してください」を出す（403 で返すと、セッションが 8 時間残り、ガードとログイン画面の間で行き来を繰り返すおそれがあるため。#94）
- 画面のガード（`RequireRole`）は、`/me` の `roles` に画面のロールがあれば通す。無ければその画面のログイン画面へ送る。採点者だけの人が管理画面を開いたときなどは、ログイン画面に「このアカウントでは使えません」と出し、別のアカウントでログインできるようにする
- ログイン画面は今どおり 3 つ（`/login`・`/grader/login`・`/admin/login`）。ログインした画面のロールを持たなければ拒否する（§17.2）。すでにその画面のロールでログインしていれば、元の画面へ戻す
- API が 401 を返したら（8 時間を過ぎた・ログアウトした・セッションが消えた）、今どおり入力途中の回答をタブに一時保存し（§7.2）、「ログインの有効期限が切れました」を出してログイン画面へ移る
- 書き込みの要求には `X-Haccoli-Request: 1` を付ける（§17.6）
- 実行時の設定（`/config.json`）から、Cognito のユーザープール・クライアントを外す（画面が使わなくなるため）
- sessionStorage には、入力途中の回答の一時保存（§7.2）だけを置く。ログインの情報は置かない。localStorage は今どおり使わない

### 17.9 CSP・インフラ

- CSP の `connect-src` から Cognito を外す（`'self'` と提出ファイルの S3 だけにする）
- API Gateway：ルートからオーソライザーを外す。`/api/admin/{proxy+}` と `/api/{proxy+}` の 2 つのルートは今どおり
- CloudFront：`/api/*` のオリジンに秘密のヘッダー（§17.4）を付ける。値は Secrets Manager のシークレット（CDK が作る。月 0.4 USD 程度）から入れる
- Cognito のアプリクライアント：`ALLOW_USER_AUTH` と `ALLOW_REFRESH_TOKEN_AUTH`（失効に使う）は今どおり。トークンの期限（アクセス・ID 60 分、リフレッシュ 8 時間）は変えない（サーバー側でログインの確認にだけ使い、すぐに失効させる）
- DynamoDB：`haccoli` テーブルの TTL を有効にする（属性 `ttl`）。候補者・採点者の API の Lambda に、セッションの `PutItem`・`DeleteItem` を許す（今の業務データのアイテムへの権限の範囲で足りるかを、実装で確かめる）。管理者 API の Lambda は、セッションの `GetItem` だけを使う

### 17.10 テスト

- UT（API）：ログインの API（Cognito はモック。チャレンジ・成功・パスコードの誤り・無効化された利用者・ロールの不一致・ログインし直したときの前のセッションの削除）、`authenticate`（Cookie なし・期限切れ・ロールの共通部分・無効化でセッションを消す）、CSRF のヘッダー、CloudFront の秘密のヘッダー、ログアウト
- UT（インフラ）：オーソライザーが無いこと、TTL、CSP の `connect-src`
- E2E：パスコードのログインは今どおり経ない。テストの仕組みが IAM でセッションをテーブルに作り（core の関数）、ブラウザに Cookie を入れて画面を開く。次のことを確かめる
  - 新しいタブ（同じブラウザの別のページ）でもログインしたまま開ける
  - 採点者と管理者を兼ねる人が、1 回のログインで両方の画面を使える
  - ログアウトすると、セッションが消え、同じ Cookie で API に通らない
  - 8 時間を過ぎたセッションでは、ログイン画面に移る（テストの仕組みが `expiresAt` を過去にしたセッションを作る）
  - 書き込みの要求（ログインの API を含む）に独自のヘッダーが無ければ 403
  - CloudFront を通らない要求（execute-api への直接の要求）は 403
  - 無効化した利用者のセッションでは、ログイン画面に移り、「このアカウントは使えません」が出る
  - sessionStorage・localStorage にログインの情報が無く、Cookie が HttpOnly（今の「localStorage を使わない」テストを置き換える）
- 今のトークンの更新・8 時間を過ぎたときのテスト（§4.2 v1.4・#94）は、セッションの形に合わせて書き換える

### 17.11 移行

- prod は構築前のため、移行はしない
- dev はデプロイで切り替える。デプロイの前に sessionStorage に入っていたログインは使えなくなるため、開いていた画面は読み込み直し、ログインし直してもらう（古い画面と新しい API を両方つなぐ仕組みは作らない。§16 と同じ）

### 17.12 実装の段階（Step 12）

1. **Step 12-1（BFF＋Cookie）**：ログインの API・セッション・`authenticate`・CSRF・CloudFront の秘密のヘッダー・ログアウト、インフラ（オーソライザーを外す・秘密のヘッダー・TTL・CSP・実行時の設定）、画面、E2E

API の認証（オーソライザー）と画面のログインは同時に変わり、片方だけをデプロイすると dev で使えなくなるため、1 つの段階（1 つの PR）で入れる。PR の中は、API・インフラ・画面・E2E の順にコミットを分ける。設計書の既存の節（§3.2・§4・§7・§10・§14.2）は、実装の PR で、変わった後の形に書き直す。
