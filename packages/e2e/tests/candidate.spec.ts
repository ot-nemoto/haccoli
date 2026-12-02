import type { Context } from "@haccoli/admin-cli/context";
import { cancelAttempt, issueAttempt, jstDate } from "@haccoli/core";
import { type Browser, expect, test } from "@playwright/test";
import {
  attemptStatus,
  EXAM_ID,
  type Fixture,
  openPage,
  prepare,
  SESSION_KEY,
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

    /** セッションの期限・ログインした時刻を書き換える（トークンはそのまま） */
    const aged = (session: string, over: { expiresAt: number; loginAt: number }) =>
      JSON.stringify({ ...JSON.parse(session), ...over });

    test("アクセストークンの期限が切れていても、ログインから 8 時間以内なら自動で更新し、ログイン画面に移らない（docs/design.md §4.2）", async ({
      browser,
    }) => {
      const session = aged(f.candidate.session, {
        expiresAt: Date.now() - 60_000,
        loginAt: Date.now() - 2 * 60 * 60 * 1000,
      });
      // 画面を開くと、一覧の API を呼ぶ前にリフレッシュトークンで更新する
      await using s = await open(browser, session, "/exam");
      await expect(s.page.getByRole("button", { name: "ログアウト" })).toBeVisible();
      // 課題が 1 件なら課題の画面へ移るため、ログイン画面でないことだけを確かめる
      expect(new URL(s.page.url()).pathname).not.toBe("/login");
      // 更新したトークン（別のアクセストークン）と、延びた期限を保存している
      await expect
        .poll(async () => {
          const saved = await s.page.evaluate((key) => sessionStorage.getItem(key), SESSION_KEY);
          const parsed = JSON.parse(saved ?? "{}") as {
            expiresAt?: number;
            tokens?: { accessToken?: string };
          };
          return (
            parsed.expiresAt !== undefined &&
            parsed.expiresAt > Date.now() &&
            parsed.tokens?.accessToken !== JSON.parse(session).tokens.accessToken
          );
        })
        .toBe(true);
    });

    test("ログインから 8 時間を過ぎていたら、ログイン画面に移る", async ({ browser }) => {
      const session = aged(f.candidate.session, {
        expiresAt: Date.now() - 60_000,
        loginAt: Date.now() - 8 * 60 * 60 * 1000 - 60_000,
      });
      await using s = await open(browser, session, "/exam");
      await expect.poll(() => new URL(s.page.url()).pathname).toBe("/login");
    });

    test("画面を開いたまま 8 時間を過ぎてから画面を移ると、ログイン画面にとどまる（リダイレクトを繰り返さない。#94）", async ({
      browser,
    }) => {
      // 受験の画面を開き、一覧（/exam）へ移る。開いている画面と違う画面へ移らないと、画面のガードを通らない。
      // 一覧から開くと、受験の数（前のテストの結果）によって受験の画面へ移るかどうかが変わるため、受験の画面から始める
      await using s = await open(browser, f.candidate.session, `/exam/${f.attemptId}`);
      await expect(s.page.getByRole("button", { name: "ログアウト" })).toBeVisible();
      expect(new URL(s.page.url()).pathname).toBe(`/exam/${f.attemptId}`);
      // 画面の時計だけを 8 時間すすめる（セッションはメモリに残ったまま、更新もできない）
      await s.page.clock.install();
      await s.page.clock.setSystemTime(Date.now() + 8 * 60 * 60 * 1000 + 60_000);
      // API を呼ばずに画面を移る（画面の中のリンクと同じく、読み込み直さない）
      await s.page.evaluate(() => {
        history.pushState({}, "", "/exam");
        dispatchEvent(new PopStateEvent("popstate"));
      });
      await expect.poll(() => new URL(s.page.url()).pathname).toBe("/login");
      await expect(s.page.getByLabel("メールアドレス")).toBeVisible();
      await expect(s.page.getByText("ログインの有効期限が切れました")).toBeVisible();
      // 使えなくなったセッションは消す
      await expect
        .poll(() => s.page.evaluate((key) => sessionStorage.getItem(key), SESSION_KEY))
        .toBeNull();
      // しばらく待っても、ログイン画面にとどまる
      await s.page.waitForTimeout(1_000);
      expect(new URL(s.page.url()).pathname).toBe("/login");
      await expect(s.page.getByLabel("メールアドレス")).toBeVisible();
    });

    // リフレッシュトークンを失効させるので、このセッションを使うテストの最後に置く
    test("ログアウトすると、セッションを消してログイン画面に戻る", async ({ browser }) => {
      await using s = await open(browser, f.candidate.session, "/exam");
      // リフレッシュトークンの失効も送る（失敗しても画面は進むので、要求そのものを確かめる）
      const revoke = s.page.waitForRequest(
        (r) => r.headers()["x-amz-target"] === "AWSCognitoIdentityProviderService.RevokeToken",
        { timeout: 10_000 },
      );
      await s.page.getByRole("button", { name: "ログアウト" }).click();
      const request = await revoke;
      expect(request.postDataJSON()).toHaveProperty("Token", expect.any(String));
      expect((await request.response())?.status()).toBe(200);
      await expect.poll(() => new URL(s.page.url()).pathname).toBe("/login");
      // 画面を読み込み直すと、テストの仕組み（openPage）がセッションを入れ直すため、読み込み直さずに確かめる
      expect(await s.page.evaluate((key) => sessionStorage.getItem(key), SESSION_KEY)).toBeNull();
      await expect(s.page.getByRole("button", { name: "ログアウト" })).toHaveCount(0);
    });
  });
