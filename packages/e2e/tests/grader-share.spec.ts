import { expect, test } from "@playwright/test";
import type { Context } from "@provenix/admin-cli/context";
import { finalizeGrade, saveGrade, startAttempt, submitAttempt } from "@provenix/core";
import {
  type Actor,
  assignGrader,
  type Fixture,
  openPage,
  prepare,
  prepareUnassignedGrader,
  settleAll,
  setUp,
  tearDown,
  tearDownStaff,
} from "../src/fixture.js";

/**
 * 評価の共有（docs/design.md §15.4・§15.7）。e2e-grader が確定した評価を、割り当てのない採点者が
 * 「すべての提出」から開いて見る。受験・採点は core で進める（採点の画面は flow.spec.ts で確かめる）
 */
test.describe
  .serial("評価の共有", () => {
    let ctx: Context;
    let candidateEmail: string;
    let f: Fixture;
    let viewer: Actor;

    test.beforeAll(async () => {
      ({ ctx, candidateEmail } = await setUp());
      f = await prepare(ctx, candidateEmail);
      await startAttempt(ctx.deps, f.attemptId, f.candidate.user.sub);
      await submitAttempt(ctx.deps, f.attemptId, f.candidate.user.sub);
      await assignGrader(f);
      // サンプルの課題（exams/sample-2026）：1-1・2-1 は 5 段階・コメントあり、1-2・1-3 は 3 段階
      const saved = await saveGrade(ctx.deps, {
        attemptId: f.attemptId,
        graderSub: f.grader.user.sub,
        items: {
          q1: { level: 4, comment: "共有のテストのコメントです。" },
          q2: { level: 2 },
          q3: { level: 3 },
          q4: { level: 5 },
        },
        overallComment: "共有のテストの総評です。",
        version: 0,
      });
      await finalizeGrade(ctx.deps, {
        attemptId: f.attemptId,
        graderSub: f.grader.user.sub,
        version: saved.version,
      });
      viewer = await prepareUnassignedGrader(ctx);
    });

    test.afterAll(async () => {
      if (!ctx) return;
      await settleAll([tearDown(ctx, candidateEmail), tearDownStaff(ctx)]);
    });

    test("割り当てのない採点者が「すべての提出」から開き、回答と確定した評価を見る（評価はできない）", async ({
      browser,
    }) => {
      await using s = await openPage(browser, f.webUrl, viewer.session, "/grader");
      const page = s.page;
      await page.getByRole("tab", { name: "すべての提出" }).click();
      await expect(page).toHaveURL(/[?&]tab=all/);
      await page.getByLabel("状態").selectOption("GRADED");
      const row = page
        .getByRole("table", { name: "すべての提出" })
        .getByRole("row")
        .filter({ hasText: f.candidate.user.name });
      await expect(row).toContainText("採点完了");
      await expect(row).toContainText("担当外");
      await row.getByRole("link", { name: f.candidate.user.name }).click();
      await expect(page).toHaveURL(new RegExp(`/grader/${f.attemptId}$`));

      await expect(page.getByText("担当外（見るだけ）")).toBeVisible();
      // 問題と回答の欄を見られる（この受験は回答せずに提出したので「未回答」「未提出」）
      await expect(page.getByText("設計上いちばん悩んだ判断")).toBeVisible();
      await expect(page.getByText("未回答").first()).toBeVisible();
      await expect(page.getByText("未提出")).toBeVisible();
      // 評価の欄・総評の欄・保存と確定のボタンは無い
      await expect(page.getByRole("radio")).toHaveCount(0);
      await expect(page.getByRole("textbox", { name: "総評" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "採点を確定する" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "下書き保存" })).toHaveCount(0);

      // e2e-grader の確定した評価が、問題ごとと総評に並ぶ
      const q1 = page.getByRole("region", { name: "1-1 のほかの採点者の評価" });
      await expect(q1).toContainText(f.grader.user.name);
      await expect(q1).toContainText("4 / 5");
      await expect(q1).toContainText("共有のテストのコメントです。");
      await expect(page.getByRole("region", { name: "1-2 のほかの採点者の評価" })).toContainText(
        "2 / 3",
      );
      await expect(page.getByRole("table", { name: "ほかの採点者の総評" })).toContainText(
        "共有のテストの総評です。",
      );
    });

    test("採点者と管理者を兼ねる人は、1 回のログインで両方の画面を使える（docs/design.md §17.1）", async ({
      browser,
    }) => {
      await using s = await openPage(browser, f.webUrl, viewer.session, "/admin");
      await expect(s.page.getByRole("button", { name: "ログアウト" })).toBeVisible();
      expect(new URL(s.page.url()).pathname).toBe("/admin");
      // 同じブラウザで採点の画面へ。ログインし直さない
      await s.page.goto("/grader");
      await expect(s.page.getByRole("heading", { name: "採点", exact: true })).toBeVisible();
      expect(new URL(s.page.url()).pathname).toBe("/grader");
    });

    test("見るだけの受験は、担当のタブには出ない", async ({ browser }) => {
      await using s = await openPage(browser, f.webUrl, viewer.session, "/grader");
      const mine = s.page.getByRole("region", { name: "担当" });
      await expect(mine).toBeVisible();
      // 一覧の読み込みが終わってから確かめる（読み込み中は一覧が無いので、件数の確認が素通りする）
      await expect(mine.getByText("読み込み中…")).toHaveCount(0);
      await expect(
        mine
          .getByRole("table", { name: "担当一覧" })
          .or(mine.getByText("現在、担当している採点はありません。")),
      ).toBeVisible();
      await expect(mine.getByRole("link", { name: f.candidate.user.name })).toHaveCount(0);
    });
  });
