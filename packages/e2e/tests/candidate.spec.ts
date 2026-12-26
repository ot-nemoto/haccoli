import { type Browser, expect, test } from "@playwright/test";
import type { Context } from "@provenix/admin-cli/context";
import { cancelAttempt, issueAttempt, jstDate } from "@provenix/core";
import {
  attemptStatus,
  deleteSession,
  EXAM_ID,
  expiredSessionFor,
  type Fixture,
  openPage,
  prepare,
  SESSION_COOKIE,
  sessionFor,
  sessionUsable,
  settleAll,
  setUp,
  tearDown,
} from "../src/fixture.js";

/**
 * 候補者の画面の状態（docs/design.md §6.3・§9）。途中保存・提出後・取消の表示と、画面のロールのガード。
 * 受験の流れの正常系は flow.spec.ts
 */
test.describe
  .serial("候補者の画面", () => {
    let ctx: Context;
    let candidateEmail: string;
    let f: Fixture;

    test.beforeAll(async () => {
      ({ ctx, candidateEmail } = await setUp());
      f = await prepare(ctx, candidateEmail);
    });

    test.afterAll(async () => {
      if (ctx) await settleAll([tearDown(ctx, candidateEmail)]);
    });

    const open = (browser: Browser, session: string, path: string) =>
      openPage(browser, f.webUrl, session, path);
    const answer = "途中まで書いた回答です。";

    test("途中保存した回答は、開き直しても残る", async ({ browser }) => {
      {
        await using s = await open(browser, f.candidate.session, `/exam/${f.attemptId}`);
        await s.page.getByRole("button", { name: "開始する" }).click();
        await s.page.getByRole("textbox", { name: "1-1 の回答" }).fill(answer);
        await s.page.getByRole("button", { name: "すべて保存" }).click();
        await expect(s.page.locator("#q-q1 .save-status")).toContainText("保存済み");
      }
      // 別の画面（タブの一時保存が無い状態）で開き直しても、サーバーに保存した内容が出る
      await using s = await open(browser, f.candidate.session, `/exam/${f.attemptId}`);
      await expect(s.page.getByRole("textbox", { name: "1-1 の回答" })).toHaveValue(answer);
      await expect(s.page.getByRole("button", { name: "開始する" })).toHaveCount(0);
    });

    test("提出した後に開き直すと、読み取り専用で、保存・提出のボタンがない", async ({
      browser,
    }) => {
      {
        await using s = await open(browser, f.candidate.session, `/exam/${f.attemptId}`);
        await s.page.getByRole("button", { name: "提出する" }).click();
        const dialog = s.page.getByRole("dialog", { name: "提出の確認" });
        // 未回答の問題があることを、提出の前に知らせる
        await expect(dialog).toContainText("未回答");
        await dialog.getByRole("button", { name: "提出する" }).click();
        await expect(s.page.getByRole("heading", { name: "提出が完了しました" })).toBeVisible();
      }
      expect(await attemptStatus(f)).toBe("SUBMITTED");

      await using s = await open(browser, f.candidate.session, `/exam/${f.attemptId}`);
      const text = s.page.getByRole("textbox", { name: "1-1 の回答" });
      await expect(text).toHaveValue(answer);
      await expect(text).not.toBeEditable();
      // すべての問題の入力を止める（記述・選択・ファイル）
      for (const box of await s.page.getByRole("textbox").all())
        await expect(box).not.toBeEditable();
      const choices = s.page.locator("input[type=radio], input[type=checkbox]");
      expect(await choices.count()).toBeGreaterThan(0);
      for (const choice of await choices.all()) await expect(choice).toBeDisabled();
      await expect(s.page.locator("input[type=file]")).toHaveCount(0);
      await expect(s.page.getByRole("button", { name: "提出する" })).toHaveCount(0);
      await expect(s.page.getByRole("button", { name: "すべて保存" })).toHaveCount(0);
    });

    test("取り消された受験は、取り消されたと出て、開始できない", async ({ browser }) => {
      const tomorrow = jstDate(new Date(Date.now() + 24 * 60 * 60 * 1000));
      const attempt = await issueAttempt(ctx.deps, {
        email: candidateEmail,
        examId: EXAM_ID,
        deadline: tomorrow,
      });
      await cancelAttempt(ctx.deps, { attemptId: attempt.attemptId });

      await using s = await open(browser, f.candidate.session, `/exam/${attempt.attemptId}`);
      await expect(s.page.getByText("この受験は取り消されました。")).toBeVisible();
      await expect(s.page.getByRole("button", { name: "開始する" })).toHaveCount(0);
      await expect(s.page.getByRole("textbox")).toHaveCount(0);
    });

    test("画面のロールが合わなければ、その画面のログインに戻る", async ({ browser }) => {
      for (const [session, path, login] of [
        [f.candidate.session, "/grader", "/grader/login"],
        [f.candidate.session, `/grader/${f.attemptId}`, "/grader/login"],
        [f.candidate.session, "/admin", "/admin/login"],
        [f.grader.session, "/exam", "/login"],
        [f.grader.session, `/exam/${f.attemptId}`, "/login"],
      ] as const) {
        await using s = await open(browser, session, path);
        // パス全体で比べる（/login で終わるかでは、/grader/login と区別できない）
        await expect.poll(() => new URL(s.page.url()).pathname, { message: path }).toBe(login);
      }
    });

    test("新しいタブで開いても、ログインしたまま開ける（docs/design.md §17.1）", async ({
      browser,
    }) => {
      await using s = await open(browser, f.candidate.session, `/exam/${f.attemptId}`);
      await expect(s.page.getByRole("button", { name: "ログアウト" })).toBeVisible();
      // 同じブラウザの別のタブ（Cookie を共有する）。sessionStorage は引き継がれない
      const tab = await s.page.context().newPage();
      await tab.goto("/exam");
      await expect(tab.getByRole("button", { name: "ログアウト" })).toBeVisible();
      expect(new URL(tab.url()).pathname).not.toBe("/login");
    });

    test("ログインから 8 時間を過ぎたセッションでは、ログイン画面に移る", async ({ browser }) => {
      const expired = await expiredSessionFor(ctx, f.candidate.user);
      await using s = await open(browser, expired, "/exam");
      await expect.poll(() => new URL(s.page.url()).pathname).toBe("/login");
      await expect(s.page.getByLabel("メールアドレス")).toBeVisible();
      // 開き直したときも、期限切れと、回答の一時保存を知らせる
      await expect(s.page.getByText("ログインの有効期限が切れました")).toBeVisible();
      await expect(
        s.page.getByText("入力途中の回答はこのタブに一時保存されています"),
      ).toBeVisible();
      // 使えない Cookie は、サーバーが消す
      await expect
        .poll(async () =>
          (await s.page.context().cookies()).filter((c) => c.name === SESSION_COOKIE),
        )
        .toEqual([]);
    });

    test("開いている間にセッションが使えなくなると、次の操作でログイン画面に移り、期限切れを知らせる（行き来を繰り返さない。#94）", async ({
      browser,
    }) => {
      const sid = await sessionFor(ctx, f.candidate.user);
      await using s = await open(browser, sid, `/exam/${f.attemptId}`);
      await expect(s.page.getByRole("button", { name: "ログアウト" })).toBeVisible();
      // ログインから 8 時間を過ぎた・ほかの画面でログアウトしたのと同じく、サーバーのセッションを消す
      await deleteSession(ctx, sid);
      // 読み込み直さずに一覧へ移る（一覧の API が 401 になる）
      await s.page.evaluate(() => {
        history.pushState({}, "", "/exam");
        dispatchEvent(new PopStateEvent("popstate"));
      });
      await expect.poll(() => new URL(s.page.url()).pathname).toBe("/login");
      await expect(s.page.getByLabel("メールアドレス")).toBeVisible();
      await expect(s.page.getByText("ログインの有効期限が切れました")).toBeVisible();
      // しばらく待っても、ログイン画面にとどまる
      await s.page.waitForTimeout(1_000);
      expect(new URL(s.page.url()).pathname).toBe("/login");
      await expect(s.page.getByLabel("メールアドレス")).toBeVisible();
    });

    test("使えないアカウント（ロールが外れた）のセッションは、サーバーが消し、ログイン画面で知らせる", async ({
      browser,
    }) => {
      // ログイン時のグループに、登録情報のロール（候補者）が無いセッション
      const sid = await sessionFor(ctx, f.candidate.user, { groups: ["grader"] });
      await using s = await open(browser, sid, "/exam");
      await expect.poll(() => new URL(s.page.url()).pathname).toBe("/login");
      await expect(
        s.page.getByText("このアカウントは使えません。管理者に確認してください。"),
      ).toBeVisible();
      expect(await sessionUsable(ctx, sid)).toBe(false);
      // 使えない Cookie は、サーバーが消す
      expect((await s.page.context().cookies()).filter((c) => c.name === SESSION_COOKIE)).toEqual(
        [],
      );
    });

    test("ログアウトすると、サーバーのセッションと Cookie を消し、同じ Cookie では API に通らない", async ({
      browser,
    }) => {
      const sid = await sessionFor(ctx, f.candidate.user);
      await using s = await open(browser, sid, "/exam");
      await s.page.getByRole("button", { name: "ログアウト" }).click();
      await expect.poll(() => new URL(s.page.url()).pathname).toBe("/login");
      await expect(s.page.getByRole("button", { name: "ログアウト" })).toHaveCount(0);
      expect(await sessionUsable(ctx, sid)).toBe(false);
      expect((await s.page.context().cookies()).filter((c) => c.name === SESSION_COOKIE)).toEqual(
        [],
      );
      // 控えておいた Cookie の値でも、もう API に通らない
      const res = await fetch(new URL("/api/me", f.webUrl), {
        headers: { Cookie: `${SESSION_COOKIE}=${sid}` },
      });
      expect(res.status).toBe(401);
    });
  });
