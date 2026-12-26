---
name: start-issue
description: 新しい作業を始めるときに使う。GitHub Issue を Label 付きで作成し、Issue に紐づけて作業するブランチを用意する。「Issue を作って」「この作業を始めて」「〇〇を実装して」など、コード変更を伴う作業の着手時に使う。既存 Issue の番号が指定されたときは Issue 作成を飛ばしてブランチの用意から行う。
---

# start-issue

共通ルール（WORKFLOW）の手順 1（Issue を作る）と手順 3（ブランチを用意する）を実行します。手順 2（調査と計画）は、Issue を作ったあとに行います。

GitHub の操作には `gh api`（REST）を使います。クラウドのセッションでは `gh issue`・`gh pr`・`gh label`・`gh repo view` などが使えない（GraphQL を使うため）ので、手元でも同じ手順にそろえています。`{owner}/{repo}` は `gh` が git の remote から自動で埋めます。

## 1. 準備

```bash
gh api 'repos/{owner}/{repo}' -q '.full_name + " " + .default_branch'
gh api 'repos/{owner}/{repo}/labels?per_page=100' -q '.[].name'
echo "CLAUDE_CODE_REMOTE=${CLAUDE_CODE_REMOTE:-}"
```

- 2 行目の結果がデフォルトブランチ。
- `CLAUDE_CODE_REMOTE=true` ならクラウドのセッション。ブランチの用意（このスキルの手順 4）が手元と違う。

次の Label がリポジトリにない場合は、ないものだけ作る（既存の Label は変更しない）。

```bash
gh api -X POST 'repos/{owner}/{repo}/labels' -f name=enhancement   -f color=a2eeef -f description='新機能'
gh api -X POST 'repos/{owner}/{repo}/labels' -f name=fix           -f color=d73a4a -f description='不具合の修正'
gh api -X POST 'repos/{owner}/{repo}/labels' -f name=testing       -f color=fbca04 -f description='テストの追加・修正'
gh api -X POST 'repos/{owner}/{repo}/labels' -f name=documentation -f color=0075ca -f description='ドキュメント'
gh api -X POST 'repos/{owner}/{repo}/labels' -f name=ci            -f color=5319e7 -f description='CI/CD・GitHub Actions・Dependabot などインフラ寄りの変更'
```

## 2. Issue の本文を書く

ユーザーの依頼から、タイトル・Label・目的・完了条件を決める。Label は `enhancement` / `fix` / `testing` / `documentation` / `ci` から選ぶ。どれか迷うときや、目的・完了条件が依頼から読み取れないときはユーザーに確認する。

ほかの欄は、必要なときだけ書く（不要なら見出しごと省く）。

- 親 Issue: 子 Issue のときだけ、本文の先頭に書く。子 Issue でなければ、この行を書かない。
- 触るファイル: 追加・変更・削除するファイル。作るときに分からなければ省き、手順 5 で方針の承認を求める前に書き足す。子 Issue は、作るときに書く（窓口のセッションが、並列にできるかを判断するため）。
- 確認事項: 対応後に確認すべき内容（動作確認・表示確認・コマンドの実行結果など）がある場合に、具体的に書く。人にしか確認できない項目（実機・ホストでの操作、Dev Container の Rebuild など）は、先頭に「（人が確認）」を付け、エージェントが確認できない理由を括弧で添える。

本文は一時ファイルに書く（ファイルの作成と Issue の作成は、別々のコマンドで行う。フックがファイルの中身を確認するため）。

例は、すべての欄を書いた場合（子 Issue で、人が確認する項目がある場合）。不要な欄は消す。

```markdown
親 Issue: #<番号>（<親 Issue の中のどの作業か>）

## 目的
<なぜこの作業が必要か>

## 完了条件
- [ ] <何ができたら完了か>

## 触るファイル
- <追加・変更・削除するファイル>

## 確認事項
- [ ] <対応後に確認すること（何をどう確かめるか）>
- [ ] （人が確認）<確認すること>（<エージェントが確認できない理由>）
```

## 3. Issue を作る

```bash
gh api -X POST 'repos/{owner}/{repo}/issues' \
  -f title='<タイトル>' \
  -f 'labels[]=<label>' \
  -F body=@<本文のファイル> \
  -q '.number, .html_url'
```

- Label を複数付けるときは、`-f 'labels[]=<label>'` を繰り返す。
- 本文を標準入力（`--input -` や `-F body=@-`）で渡さない。フックが中身を確認できないためブロックされる。

既存の Issue 番号が指定された場合は作成せず、内容を確認する。

```bash
gh api 'repos/{owner}/{repo}/issues/<番号>' -q '{title, labels: [.labels[].name], body}'
```

- Label が付いていなければ付ける: `gh api -X POST 'repos/{owner}/{repo}/issues/<番号>/labels' -f 'labels[]=<label>'`
- 確認すべき内容があるのに「確認事項」がなければ、本文をファイルに書き出して追記し、`gh api -X PATCH 'repos/{owner}/{repo}/issues/<番号>' -F body=@<本文のファイル>` で更新する。
- 子 Issue（本文の先頭に「親 Issue: #<番号>」がある）は、「触るファイル」と、承認済みの方針（この Issue か親 Issue のコメント）があるかも確認する。あれば、手順 5 の調査と計画を改めて行わず、方針に沿って実装に進んでよい（共通ルールの「進め方」）。

## 4. ブランチを用意する

作業ツリーに未コミットの変更がないことを `git status` で確認してから行う。

**手元（`CLAUDE_CODE_REMOTE` が `true` でない）**: `gh issue develop` でブランチを作り、Issue の Development 欄に紐づける。

```bash
git fetch origin
gh issue develop <Issue番号> --base <デフォルトブランチ> --name <label>/<Issue番号>-<短い英語の説明> --checkout
```

**クラウドのセッション（`CLAUDE_CODE_REMOTE=true`）**: `gh issue develop` は使えない。ブランチは次のどちらかで用意し、PR の本文の `Closes #<Issue番号>` で Issue に紐づける（共通ルールの手順 3）。

- セッションに作業ブランチが指示されている（例: 「ブランチ `claude/...` で作業する」、出力先のブランチを指定して起動された）: そのブランチを使い、デフォルトブランチの最新に合わせる。

  ```bash
  git branch --show-current
  git fetch origin <デフォルトブランチ>
  git merge --ff-only origin/<デフォルトブランチ>
  ```

- 指示がない: 手元と同じ命名規則で、デフォルトブランチの最新から作る。

  ```bash
  git fetch origin <デフォルトブランチ>
  git checkout -b <label>/<Issue番号>-<短い英語の説明> origin/<デフォルトブランチ>
  ```

- `git merge --ff-only` が失敗する（ブランチにデフォルトブランチにないコミットがある）場合は、ほかの作業が残っている可能性がある。勝手に履歴を書き換えず、ユーザーに確認する。

## 5. 報告と、調査・計画

Issue の URL と、作業するブランチ名をユーザーに伝える。

そのあと、共通ルールの手順 2（調査と計画）を行う。調査結果と方針を Issue にコメントで書き、触るファイルと確認事項を Issue の本文に書いて（本文の更新は手順 3 と同じ `PATCH`）、ユーザーに方針の承認を求める。承認を得てから実装に進む。

```markdown
## 調査結果

### 確認した事実
- <読んだ・実行して確かめたこと（根拠も書く）>

### 確認していないこと（推測）
- <確かめていないこと>

## 方針（案）
- <何をどう変えるか>
- 触るファイル（と、ある場合は確認事項）は、Issue の本文に書いた
```

- コメントは本文と同じくファイルに書き、`gh api -X POST 'repos/{owner}/{repo}/issues/<Issue番号>/comments' -F body=@<ファイル>` で付ける。
- 承認を得たら、そのことを Issue にコメントで残し、方針に沿って本文の「触るファイル」と「確認事項」を見直す。

依頼の中で直す場所と直し方まで具体的に決まっている場合は、承認を省いてよい（省いたことと理由を Issue に書く）。省いた場合も、実装を始める前に本文の「触るファイル」を書く。
