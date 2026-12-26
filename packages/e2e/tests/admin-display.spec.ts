import { expect, test } from "@playwright/test";
import type { Context } from "@provenix/admin-cli/context";
import {
  deleteE2eAudit,
  type E2eAuditRef,
  newE2eAuditRef,
  putE2eStartedAudit,
} from "@provenix/admin-cli/testing";
import { startAttempt, submitAttempt } from "@provenix/core";
import {
  type Fixture,
  openPage,
  prepare,
  prepareStaff,
  type StaffFixture,
  settleAll,
  setUp,
  tearDown,
  tearDownStaff,
} from "../src/fixture.js";

/**
 * 管理画面の表示（docs/design.md §14.7、docs/runbook.md 2.9）。採点者が未割り当ての提出（ダッシュボード）と、
 * 結果不明の監査ログ。受験は core で提出まで進める（候補者の画面は candidate.spec.ts で確かめる）
 */
test.describe
  .serial("管理画面の表示", () => {
    let ctx: Context;
    let candidateEmail: string;
    let f: Fixture;
    let staff: StaffFixture;
    let audit: E2eAuditRef | undefined;

    test.beforeAll(async () => {
      ({ ctx, candidateEmail } = await setUp());
      f = await prepare(ctx, candidateEmail);
      staff = await prepareStaff(ctx);
      // 採点者を割り当てずに提出まで進める
      await startAttempt(ctx.deps, f.attemptId, f.candidate.user.sub);
      await submitAttempt(ctx.deps, f.attemptId, f.candidate.user.sub);
    });

    test.afterAll(async () => {
      if (!ctx) return;
      await settleAll([
        tearDown(ctx, candidateEmail),
        tearDownStaff(ctx),
        ...(audit ? [deleteE2eAudit(ctx, audit)] : []),
      ]);
    });

    test("ダッシュボードに、採点者が未割り当ての提出が出る", async ({ browser }) => {
      // 表は提出の古い順に 20 件まで。共有の dev に未割り当ての提出が 20 件以上残っていると、
      // この実行の提出は表に入らない（その場合は dev の古い受験を片付ける）
      await using s = await openPage(browser, staff.webUrl, staff.admin.session, "/admin");
      const unassigned = s.page.getByRole("table", { name: "採点者が未割り当ての提出" });
      const row = unassigned.getByRole("row").filter({ hasText: f.candidate.user.name });
      await expect(row).toBeVisible();
      await expect(row).toContainText("提出済み");
      await expect(row.getByRole("link").first()).toHaveAttribute(
        "href",
        `/admin/attempts/${f.attemptId}`,
      );
    });

    test("結果不明の監査ログがあると、件数を案内し、結果を「結果不明」と出す", async ({
      browser,
    }) => {
      // 本物の操作では、記録の途中で止まったときにしか残らないため、目印を付けた記録を書く（終了時に消す）
      // 書く前に場所を決めておき、書いた結果が分からなくても終了時に消せるようにする
      audit = newE2eAuditRef();
      await putE2eStartedAudit(ctx, audit, f.candidate.user.sub);
      await using s = await openPage(browser, staff.webUrl, staff.admin.session, "/admin/audit");
      // 画面は開いた時点の月を出すので、月末をまたいでも書いた月を見るよう、記録の月を選ぶ
      await s.page
        .getByLabel("月", { exact: true })
        .fill(`${audit.month.slice(0, 4)}-${audit.month.slice(4)}`);
      await expect(s.page.getByRole("status")).toContainText(/結果不明の記録が \d+\s*件あります/);
      const row = s.page.getByRole("row").filter({ hasText: f.candidate.user.name }).filter({
        hasText: "結果不明",
      });
      await expect(row).toHaveCount(1);
      await expect(row).toContainText("無効化");
    });
  });
