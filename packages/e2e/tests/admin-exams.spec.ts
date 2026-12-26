import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { Context } from "@provenix/admin-cli/context";
import { deleteE2eExam } from "@provenix/admin-cli/testing";
import { getExamVersion, parseExamDefinition, publishExam, type UserProfile } from "@provenix/core";
import {
  openPage,
  prepareCandidate,
  prepareStaff,
  type StaffFixture,
  settleAll,
  setUp,
  tearDown,
  tearDownStaff,
} from "../src/fixture.js";

/**
 * 課題の作成・編集・公開（docs/design.md §14.5・§14.7）。常設の管理者 e2e-admin が、この実行用の
 * 課題（e2e-exam-…）を画面で作って公開し、その課題に受験を発行する。終了時に、課題は IAM で削除し、
 * 候補者は user:purge と同じ処理で削除する（監査ログは残る）
 */
test.describe
  .serial("管理画面の課題", () => {
    let ctx: Context;
    let f: StaffFixture;
    let candidateEmail: string;
    let candidate: UserProfile;
    const examId = `e2e-exam-${Date.now()}-${randomBytes(3).toString("hex")}`;
    const title = "E2E 画面で作った課題";

    test.beforeAll(async () => {
      ({ ctx, candidateEmail } = await setUp());
      candidate = await prepareCandidate(ctx, candidateEmail);
      f = await prepareStaff(ctx);
    });

    test.afterAll(async () => {
      if (!ctx) return;
      await settleAll([
        tearDown(ctx, candidateEmail),
        tearDownStaff(ctx),
        deleteE2eExam(ctx, examId),
      ]);
    });

    test("管理者が新しい課題を作り、問題を編集して下書きを保存する", async ({
      browser,
    }, testInfo) => {
      await using s = await openPage(browser, f.webUrl, f.admin.session, "/admin/exams");
      const page = s.page;
      await page.getByRole("button", { name: "新しい課題を作る" }).click();
      const create = page.getByRole("form", { name: "新しい課題" });
      await create.getByLabel("課題 ID").fill(examId);
      await create.getByLabel("題名").fill(title);
      await create.getByRole("button", { name: "作成して編集する" }).click();
      await expect(page).toHaveURL(new RegExp(`/admin/exams/${examId}$`));

      // 新しい課題は、見出しが空のセクション 1 つと問題 1 つ（docs/design.md §16.2）。
      // 見出しと問題文が空なので、公開の前に直すべき点が出る
      const problems = page.getByRole("region", { name: "公開の前に直すべき点" });
      await expect(problems).toContainText("セクション 1の見出し");
      await expect(problems).toContainText("1-1の本文");
      await expect(page.getByRole("button", { name: "公開する" })).toBeDisabled();

      const s1 = page.getByRole("region", { name: "セクション 1", exact: true });
      await s1.getByLabel("見出し").fill("基本問題");
      await s1.getByLabel("説明文（Markdown。任意）").fill("基本の **問題** です。");
      // 最後の 1 つのセクションは削除できない
      await expect(
        s1.locator(".question-editor-header").first().getByRole("button", { name: "削除" }),
      ).toBeDisabled();

      const q1 = page.getByRole("region", { name: "1-1", exact: true });
      await q1
        .getByLabel("問題文（Markdown）")
        .fill("あなたの好きな **アルゴリズム** を説明してください。");
      // 保存できない値は、保存の前に項目を示す
      await q1.getByLabel("最大文字数").fill("0");
      await page.getByRole("button", { name: "下書きを保存" }).click();
      await expect(page.getByRole("region", { name: "保存できない値" })).toContainText(
        "1-1の最大文字数: 1〜100,000 の整数を入れてください",
      );
      await q1.getByLabel("最大文字数").fill("2000");
      await expect(page.getByRole("region", { name: "保存できない値" })).toHaveCount(0);
      // 評価の設定（docs/design.md §15.2）。新しい問題は 3 段階・コメント欄あり
      await expect(q1.getByLabel("評価の段階")).toHaveValue("3");
      await expect(q1.getByLabel("採点者のコメント欄を出す")).toBeChecked();
      await q1.getByLabel("採点者のコメント欄を出す").uncheck();
      // 配点・正解・採点基準の欄は無い
      await expect(q1.getByLabel("配点")).toHaveCount(0);
      await expect(q1.getByLabel(/採点基準/)).toHaveCount(0);

      // 選択式の問題を、セクション 1 の末尾に足す
      await s1
        .getByRole("combobox", { name: "回答形式", exact: true })
        .last()
        .selectOption("choice");
      await s1.getByRole("button", { name: "問題を追加" }).click();
      const q2 = page.getByRole("region", { name: "1-2", exact: true });
      await q2.getByLabel("問題文（Markdown）").fill("HTTP で冪等なメソッドを選んでください。");
      await expect(q2.getByLabel("評価の段階")).toHaveValue("3");
      await q2.getByLabel("評価の段階").selectOption("5");
      await q2.getByLabel("複数選択できる").check();
      await q2.getByLabel("選択肢 1 の表示").fill("GET");
      await q2.getByLabel("選択肢 2 の表示").fill("POST");
      await q2.getByRole("button", { name: "選択肢を追加" }).click();
      await q2.getByLabel("選択肢 3 の表示").fill("PUT");
      // 正解の欄は無い
      await expect(q2.getByLabel(/は正解/)).toHaveCount(0);
      await q2.getByRole("button", { name: "選択肢を追加" }).click();
      await q2.getByLabel("選択肢 4 の表示").fill("DELETE");
      await q2
        .getByRole("row")
        .filter({ has: page.getByLabel("選択肢 4 の表示") })
        .getByRole("button", { name: "削除" })
        .click();
      await expect(q2.getByLabel("選択肢 4 の表示")).toHaveCount(0);

      // セクション 2 を足し、選択式の問題を「下へ」で境目をまたいで動かす（1-2 → 2-1）
      await page.getByRole("button", { name: "セクションを追加" }).click();
      const s2 = page.getByRole("region", { name: "セクション 2", exact: true });
      await s2.getByLabel("見出し").fill("応用問題");
      await q2.locator(".question-editor-header").getByRole("button", { name: "下へ" }).click();
      const moved = page.getByRole("region", { name: "2-1", exact: true });
      await expect(moved.getByLabel("選択肢 1 の表示")).toHaveValue("GET");
      await expect(page.getByRole("region", { name: "1-2", exact: true })).toHaveCount(0);
      // 中に問題があるセクションは削除できない
      await expect(
        s2.locator(".question-editor-header").first().getByRole("button", { name: "削除" }),
      ).toBeDisabled();
      await expect(page.getByText("保存していない変更があります")).toBeVisible();

      // ファイル提出の問題を、セクション 2 の末尾に足す（2-2）
      await s2.getByRole("combobox", { name: "回答形式", exact: true }).last().selectOption("file");
      await s2.getByRole("button", { name: "問題を追加" }).click();
      await page
        .getByRole("region", { name: "2-2", exact: true })
        .getByLabel("問題文（Markdown）")
        .fill("作ったものを zip で提出してください。");

      await page.getByRole("button", { name: "下書きを保存" }).click();
      await expect(page.getByRole("status")).toHaveText("下書きを保存しました。");
      await expect(problems).toHaveCount(0);
      await expect(page.getByRole("button", { name: "公開する" })).toBeEnabled();
      await page.screenshot({ path: testInfo.outputPath("exam-edit.png"), fullPage: true });

      // 保存していない変更があるうちは公開できず、先に保存するよう案内する
      const intro = page.getByLabel("冒頭説明（Markdown）");
      await intro.fill("保存前の説明");
      await expect(page.getByRole("button", { name: "公開する" })).toBeDisabled();
      await expect(page.getByText("公開するには、先に下書きを保存してください。")).toBeVisible();
      await intro.fill("");
      await page.getByRole("button", { name: "下書きを保存" }).click();
      await expect(page.getByRole("status")).toHaveText("下書きを保存しました。");
      await expect(page.getByRole("button", { name: "公開する" })).toBeEnabled();

      // まだ公開していない課題は、一覧で「未公開」と出る
      await page.getByRole("link", { name: "課題の一覧へ" }).click();
      const row = page.getByRole("table", { name: "課題の一覧" }).getByRole("row").filter({
        hasText: examId,
      });
      await expect(row).toContainText("未公開");
    });

    test("プレビューで候補者の画面と評価の設定を確かめ、公開する", async ({
      browser,
    }, testInfo) => {
      await using s = await openPage(browser, f.webUrl, f.admin.session, `/admin/exams/${examId}`);
      const page = s.page;
      await page.getByRole("tab", { name: "プレビュー" }).click();
      const preview = page.getByRole("region", { name: "プレビュー" });
      await expect(preview.getByRole("heading", { name: title })).toBeVisible();
      // セクションの見出し・説明文と、「1-1」の番号（docs/design.md §16）
      await expect(preview.getByRole("heading", { name: "1. 基本問題" })).toBeVisible();
      await expect(preview.getByRole("heading", { name: "2. 応用問題" })).toBeVisible();
      await expect(preview.locator("strong", { hasText: "問題" })).toBeVisible();
      await expect(preview.getByRole("heading", { name: "2-1" })).toBeVisible();
      await expect(preview.locator("strong", { hasText: "アルゴリズム" })).toBeVisible();
      // 候補者と同じ回答欄（回答はできない）
      await expect(preview.getByRole("checkbox", { name: "PUT" })).toBeDisabled();
      // 記述問題のタブも候補者と同じ「編集」（見る側の画面の「原文」ではない）。入力はできない
      const q11 = preview.getByRole("region", { name: "1-1", exact: true });
      await expect(q11.getByRole("button", { name: "編集", exact: true })).toBeVisible();
      await expect(q11.getByRole("button", { name: "原文" })).toHaveCount(0);
      await expect(q11.getByRole("textbox", { name: "1-1 の回答" })).not.toBeEditable();
      await expect(q11).toContainText("未回答");
      // ファイル提出の選択欄（押せない）とサイズの上限・注意書きも、候補者と同じに出る
      const q22 = preview.getByRole("region", { name: "2-2", exact: true });
      await expect(q22.getByLabel(/zip ファイルを選択（20MB\s*まで）/)).toBeDisabled();
      await expect(q22).toContainText("秘密情報は含めないでください");
      await expect(q22).toContainText("未回答");
      await expect(preview).toContainText("3 段階・コメント欄なし");
      await expect(preview).toContainText("5 段階・コメント欄あり");
      await expect(preview).not.toContainText("正解");
      await expect(preview).not.toContainText("採点基準");
      await page.screenshot({ path: testInfo.outputPath("exam-preview.png"), fullPage: true });

      await page.getByRole("button", { name: "公開する" }).click();
      const dialog = page.getByRole("dialog", { name: "課題の公開" });
      await expect(dialog).toContainText("新しい版（v1）");
      await dialog.getByRole("button", { name: "公開する" }).click();
      await expect(page.getByRole("status")).toContainText("v1 として公開しました");
      await expect(page.getByRole("table", { name: "版の履歴" })).toContainText("v1");

      // 公開した版は、公開時の検証（既定値の補完を含む）を通った定義になっている
      const v1 = await getExamVersion(ctx.deps, examId, 1);
      expect(v1?.sections.map((s) => [s.title, s.body, s.questions.map((q) => q.qid)])).toEqual([
        ["基本問題", "基本の **問題** です。", ["q1"]],
        ["応用問題", undefined, ["q2", "q3"]],
      ]);
      expect(v1?.sections[0]?.questions[0]).toMatchObject({
        type: "text",
        maxLength: 2000,
        evaluation: { scale: 3, comment: false },
      });
      expect(v1?.sections[1]?.questions[0]).toMatchObject({
        type: "choice",
        multiple: true,
        evaluation: { scale: 5, comment: true },
      });
      expect(v1?.sections[1]?.questions[0]).not.toHaveProperty("rubric");
      expect(v1?.sections[1]?.questions[1]).toMatchObject({
        type: "file",
        file: { maxSizeMB: 20 },
      });

      await page.getByRole("link", { name: "課題の一覧へ" }).click();
      const row = page.getByRole("table", { name: "課題の一覧" }).getByRole("row").filter({
        hasText: examId,
      });
      await expect(row).toContainText("v1");
      await expect(row).toContainText("公開済み");
      await page.screenshot({ path: testInfo.outputPath("exams.png"), fullPage: true });
    });

    test("公開した課題に、受験を発行できる", async ({ browser }) => {
      await using s = await openPage(browser, f.webUrl, f.admin.session, "/admin/attempts");
      const page = s.page;
      await page.getByRole("button", { name: "受験を発行する" }).click();
      const form = page.getByRole("form", { name: "受験の発行" });
      await form.getByLabel("候補者のメールアドレス").fill(candidateEmail);
      await form.getByRole("combobox", { name: "課題" }).selectOption(examId);
      await form.getByRole("button", { name: "発行する" }).click();
      await expect(page.getByRole("status")).toContainText(
        `${candidate.name} さんに「${title}」を発行しました`,
      );
    });

    test("CLI で新しい版が投入された後は、古い下書きを公開できず、最新版から作り直せる", async ({
      browser,
    }) => {
      await using s = await openPage(browser, f.webUrl, f.admin.session, `/admin/exams/${examId}`);
      const page = s.page;
      await page.getByLabel("題名", { exact: true }).fill(`${title}（画面で編集）`);
      await page.getByRole("button", { name: "下書きを保存" }).click();
      await expect(page.getByRole("status")).toHaveText("下書きを保存しました。");

      // その後に、スーパー管理者が CLI（exam:publish と同じ処理）で v2 を投入する
      const v1 = await getExamVersion(ctx.deps, examId, 1);
      if (!v1) throw new Error("v1 がありません");
      await publishExam(ctx.deps, { ...v1, title: `${title}（CLI で投入）` });

      await page.reload();
      const warning = page.getByRole("alert").filter({ hasText: "このままでは公開できません" });
      await expect(warning).toContainText("v1 を元にしていますが、その後に v2 が公開されました");
      await expect(page.getByRole("button", { name: "公開する" })).toBeDisabled();
      await warning.getByRole("button", { name: "最新版から作り直す" }).click();
      const dialog = page.getByRole("dialog", { name: "最新版から作り直す" });
      await expect(dialog).toContainText("下書きで編集した内容は失われます");
      await dialog.getByRole("button", { name: "作り直す" }).click();
      await expect(warning).toHaveCount(0);
      await expect(page.getByLabel("題名", { exact: true })).toHaveValue(`${title}（CLI で投入）`);

      // 最新版と同じ内容なので、公開しても新しい版は作らない
      await page.getByRole("button", { name: "公開する" }).click();
      await page
        .getByRole("dialog", { name: "課題の公開" })
        .getByRole("button", { name: "公開する" })
        .click();
      await expect(page.getByRole("status")).toContainText("最新版（v2）と同じ内容");
    });

    test("保存していない変更があるときは、画面を離れる前に確かめる", async ({ browser }) => {
      await using s = await openPage(browser, f.webUrl, f.admin.session, `/admin/exams/${examId}`);
      const page = s.page;
      await page.getByLabel("冒頭説明（Markdown）").fill("保存しない変更");
      let asked = "";
      page.once("dialog", (d) => {
        asked = d.message();
        void d.dismiss();
      });
      await page.getByRole("link", { name: "課題", exact: true }).click();
      expect(asked).toContain("保存していない変更があります");
      await expect(page).toHaveURL(new RegExp(`/admin/exams/${examId}$`));
    });

    test("画面を閉じる・再読み込みする前にも確かめ、取りやめれば入力が残る", async ({
      browser,
    }) => {
      await using s = await openPage(browser, f.webUrl, f.admin.session, `/admin/exams/${examId}`);
      const page = s.page;
      const intro = page.getByLabel("冒頭説明（Markdown）");
      await intro.fill("閉じる前の変更");
      /** beforeunload のダイアログが出たら取りやめ、その種類を返す */
      const dismissed = () =>
        new Promise<string>((resolve) =>
          page.once("dialog", (d) => void d.dismiss().then(() => resolve(d.type()))),
        );

      // 閉じる：取りやめたので閉じない
      let dialog = dismissed();
      await page.close({ runBeforeUnload: true });
      expect(await dialog).toBe("beforeunload");
      expect(page.isClosed()).toBe(false);
      await expect(intro).toHaveValue("閉じる前の変更");

      // 再読み込み：取りやめたので読み直さない（page.reload は移動を待つため、画面から読み直す）
      dialog = dismissed();
      await page.evaluate(() => {
        window.location.reload();
      });
      expect(await dialog).toBe("beforeunload");
      await expect(intro).toHaveValue("閉じる前の変更");
    });

    test("同じ課題を 2 つの画面で編集すると、後から保存した側に競合を出し、再読み込みで最新にする", async ({
      browser,
    }) => {
      await using first = await openPage(
        browser,
        f.webUrl,
        f.admin.session,
        `/admin/exams/${examId}`,
      );
      await using second = await openPage(
        browser,
        f.webUrl,
        f.admin.session,
        `/admin/exams/${examId}`,
      );
      const introOf = (s: typeof first) => s.page.getByLabel("冒頭説明（Markdown）");
      await expect(introOf(second)).toBeVisible();

      await introOf(first).fill("先に保存した説明");
      await first.page.getByRole("button", { name: "下書きを保存" }).click();
      await expect(first.page.getByRole("status")).toHaveText("下書きを保存しました。");

      await introOf(second).fill("後から保存しようとした説明");
      await second.page.getByRole("button", { name: "下書きを保存" }).click();
      const reload = second.page.getByRole("button", {
        name: "再読み込み（この画面の変更は失われます）",
      });
      await expect(reload).toBeVisible();
      await expect(second.page.getByRole("status")).toHaveCount(0);
      await reload.click();
      await expect(introOf(second)).toHaveValue("先に保存した説明");
    });
  });

/**
 * 下書きを初めて保存するときの版の保護（docs/design.md §14.5 の startedFrom）。画面は編集を始めた版を送り、
 * サーバーはそれを下書きの元にする。送らないと、画面を開いた後に CLI で入った版を元にしたことになり、
 * 画面の内容でその版を上書きして公開できてしまう
 */
test.describe("管理画面の課題（下書きの版の保護）", () => {
  let ctx: Context;
  let f: StaffFixture;
  const examId = `e2e-exam-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const definition = (title: string) =>
    parseExamDefinition({
      examId,
      title,
      intro: "",
      sections: [{ title: "見出し", questions: [{ qid: "q1", type: "text", body: "本文" }] }],
    });

  test.beforeAll(async () => {
    ({ ctx } = await setUp());
    f = await prepareStaff(ctx);
    // 公開済みで、下書きのない課題（CLI の exam:publish と同じ処理）
    await publishExam(ctx.deps, definition("E2E 版の保護 v1"));
  });

  test.afterAll(async () => {
    if (!ctx) return;
    await settleAll([tearDownStaff(ctx), deleteE2eExam(ctx, examId)]);
  });

  test("画面を開いた後に CLI で新しい版が入ったら、初めて保存した下書きは開いた版を元にし、公開できない", async ({
    browser,
  }) => {
    await using s = await openPage(browser, f.webUrl, f.admin.session, `/admin/exams/${examId}`);
    const page = s.page;
    await expect(page.getByLabel("題名", { exact: true })).toHaveValue("E2E 版の保護 v1");

    // 画面で編集している間に、スーパー管理者が CLI で v2 を投入する
    await publishExam(ctx.deps, definition("E2E 版の保護 v2"));

    await page.getByLabel("冒頭説明（Markdown）").fill("画面での編集");
    await page.getByRole("button", { name: "下書きを保存" }).click();
    await expect(page.getByRole("status")).toContainText("下書きを保存しました");
    const warning = page.getByRole("alert").filter({ hasText: "このままでは公開できません" });
    await expect(warning).toContainText("v1 を元にしていますが、その後に v2 が公開されました");
    await expect(page.getByRole("button", { name: "公開する" })).toBeDisabled();
    // 版は CLI で入れた v2 のまま（画面の内容で新しい版を作っていない・v2 を書き換えていない）
    expect(await getExamVersion(ctx.deps, examId, 3)).toBeUndefined();
    expect((await getExamVersion(ctx.deps, examId, 2))?.title).toBe("E2E 版の保護 v2");
  });
});
