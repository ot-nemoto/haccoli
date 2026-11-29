import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Context } from "@haccoli/admin-cli/context";
import { type Browser, expect, type Page, test } from "@playwright/test";
import {
  type Actor,
  assignGrader,
  attemptStatus,
  type Fixture,
  openPage,
  prepare,
  prepareStaff,
  type StaffFixture,
  settleAll,
  setUp,
  tearDown,
  tearDownStaff,
  tinyZip,
} from "../src/fixture.js";

/** 候補者が提出するファイル。ダウンロードした中身・画面の SHA-256 と比べる */
const SUBMITTED_ZIP = tinyZip("README.md", "# E2E\n");
const SUBMITTED_SHA256 = createHash("sha256").update(SUBMITTED_ZIP).digest("hex");

/**
 * 受験の発行 → 候補者の回答・提出 → 採点者の割り当て → 採点・確定 → 管理者の閲覧 までの一連の流れ。
 * ログイン画面（OTP の入力）は対象外。提出ファイルのダウンロードは、実際の S3 の署名付き URL を通す
 */
test.describe
  .serial("受験から採点の確定まで", () => {
    let ctx: Context;
    let candidateEmail: string;
    let f: Fixture;
    // 管理者の閲覧のテストでだけ使う（常設の e2e-admin がなくても、受験と採点の流れは確かめられる）
    let staff: StaffFixture | undefined;

    test.beforeAll(async () => {
      ({ ctx, candidateEmail } = await setUp());
      f = await prepare(ctx, candidateEmail);
    });

    test.afterAll(async () => {
      if (!ctx) return;
      await settleAll([tearDown(ctx, candidateEmail), ...(staff ? [tearDownStaff(ctx)] : [])]);
    });

    test("候補者が回答して提出する", async ({ browser }) => {
      await using session = await open(browser, f, f.candidate, "/exam");
      const { page } = session;
      // 課題が 1 件だけなら、課題の画面に自動で移る
      await expect(page).toHaveURL(new RegExp(`/exam/${f.attemptId}$`));
      await page.getByRole("button", { name: "開始する" }).click();

      await page.getByRole("textbox", { name: "問 1 の回答" }).fill("E2E テストの回答です。");
      await page.getByRole("radio", { name: "PUT" }).check();
      await page.getByRole("checkbox", { name: "SQL をプレースホルダで組み立てる" }).check();
      await page.getByRole("checkbox", { name: "出力時に HTML エスケープする" }).check();
      await page.locator("#q-q4 input[type=file]").setInputFiles({
        name: "answer.zip",
        mimeType: "application/zip",
        buffer: SUBMITTED_ZIP,
      });
      // 保存・アップロードの完了を待たずに提出する（通信中の提出は、完了を待ってから判定される。#19）
      await page.getByRole("button", { name: "すべて保存" }).click();
      await page.getByRole("button", { name: "提出する" }).click();
      await page
        .getByRole("dialog", { name: "提出の確認" })
        .getByRole("button", { name: "提出する" })
        .click();

      await expect(page.getByRole("heading", { name: "提出が完了しました" })).toBeVisible();
      expect(await attemptStatus(f)).toBe("SUBMITTED");
    });

    test("採点者が採点して確定する", async ({ browser }) => {
      await assignGrader(f);
      await using session = await open(browser, f, f.grader, "/grader");
      const { page } = session;
      // 採点者は使い回すため、この実行の受験をリンク先で特定する
      await page.locator(`a[href="/grader/${f.attemptId}"]`).click();
      await expect(page).toHaveURL(new RegExp(`/grader/${f.attemptId}$`));
      // 提出した回答が表示される
      await expect(page.getByText("E2E テストの回答です。")).toBeVisible();
      await expect(page.getByText("answer.zip")).toBeVisible();
      // 提出ファイルは、画面の SHA-256 と一致する中身をダウンロードできる
      await expectSubmittedFile(page);

      const scores = page.getByRole("spinbutton");
      await expect(scores).toHaveCount(4);
      for (const [i, score] of [40, 20, 30, 0].entries()) await scores.nth(i).fill(String(score));
      await page.getByRole("textbox", { name: "総評" }).fill("E2E テストの総評です。");

      await page.getByRole("button", { name: "採点を確定する" }).click();
      await page
        .getByRole("dialog", { name: "採点の確定" })
        .getByRole("button", { name: "確定する" })
        .click();

      await expect(page.getByText("採点を確定しました。")).toBeVisible();
      expect(await attemptStatus(f)).toBe("GRADED");
    });

    test("確定した採点を開き直すと、読み取り専用で、保存・確定のボタンがない", async ({
      browser,
    }) => {
      await using session = await open(browser, f, f.grader, `/grader/${f.attemptId}`);
      const { page } = session;
      await expect(page.getByText(/確定済み（/)).toBeVisible();
      const scores = page.getByRole("spinbutton");
      await expect(scores).toHaveCount(4);
      for (const score of await scores.all()) await expect(score).not.toBeEditable();
      await expect(scores.first()).toHaveValue("40");
      const overall = page.getByRole("textbox", { name: "総評" });
      await expect(overall).toHaveValue("E2E テストの総評です。");
      await expect(overall).not.toBeEditable();
      await expect(page.getByRole("button", { name: "採点を確定する" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "下書き保存" })).toHaveCount(0);
    });

    test("管理者が受験の詳細で、回答・採点・総評を見て、提出ファイルをダウンロードする", async ({
      browser,
    }) => {
      staff = await prepareStaff(ctx);
      await using session = await openPage(
        browser,
        staff.webUrl,
        staff.admin.session,
        `/admin/attempts/${f.attemptId}`,
      );
      const { page } = session;
      const answers = page.getByRole("region", { name: "回答と採点" });
      const q1 = answers.getByRole("region", { name: "問 1", exact: true });
      await expect(q1).toContainText("E2E テストの回答です。");
      await expect(q1).toContainText(`${f.grader.user.name}（確定）`);
      await expect(q1).toContainText("40 点");
      const totals = page.getByRole("table", { name: "合計と総評" });
      await expect(totals).toContainText("90");
      await expect(totals).toContainText("E2E テストの総評です。");
      await expectSubmittedFile(page);
    });
  });

/** 画面に出ている SHA-256 が提出したファイルのもので、ダウンロードした中身も同じ */
async function expectSubmittedFile(page: Page): Promise<void> {
  await expect(page.locator(".file-answer .hash")).toHaveText(SUBMITTED_SHA256);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator(".file-answer").getByRole("button", { name: "ダウンロード" }).click(),
  ]);
  expect(download.suggestedFilename()).toBe("answer.zip");
  // Playwright の一時ファイルのまま読み、コピーしない（提出物は信頼できないファイルとして扱う）
  const bytes = await readFile(await download.path());
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(SUBMITTED_SHA256);
}

const open = (browser: Browser, f: Fixture, actor: Actor, path: string) =>
  openPage(browser, f.webUrl, actor.session, path);
