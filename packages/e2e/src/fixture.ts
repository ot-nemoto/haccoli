import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { AdminListGroupsForUserCommand } from "@aws-sdk/client-cognito-identity-provider";
import { type Browser, type BrowserContext, expect, type Page } from "@playwright/test";
import { type Context, createContext } from "@provenix/admin-cli/context";
import {
  addRole,
  assignGraders,
  cancelAttempt,
  dynamoSessionStore,
  effectiveStatus,
  executePurge,
  finalizeGrade,
  findUserByEmail,
  getAttemptBundle,
  getAttemptExam,
  isRole,
  issueAttempt,
  jstDate,
  listAttemptsByCandidate,
  loadExamDir,
  planPurge,
  publishExam,
  type Role,
  registerUser,
  removeRole,
  SESSION_MAX_MS,
  s3FileVersionStore,
  saveGrade,
  type UserProfile,
} from "@provenix/core";
import { questionsOf, SESSION_COOKIE } from "@provenix/shared";

/**
 * dev 環境に対する E2E テストの準備と後片付け。
 *
 * ログインはメール OTP のため自動化できない。テストの仕組みが IAM でログインのセッションを
 * テーブルに作り（docs/design.md §17.10）、その ID を Cookie に入れて画面を開く。
 * 作ったセッションは後片付けで消す（消し損ねても、ログインから 8 時間で使えなくなり、TTL で消える）。
 */

export const EXAM_ID = "sample-2026";
/** 採点者は削除できない（user:purge は候補者のみ）ため、実行をまたいで使い回す */
export const GRADER_EMAIL = "e2e-grader@example.com";
/** 管理画面のテスト用の管理者。dev に常設する（作成は CLI の admin:add。Issue #28） */
export const ADMIN_EMAIL = "e2e-admin@example.com";
export { SESSION_COOKIE };

export interface Actor {
  user: UserProfile;
  /** ログインのセッション ID（Cookie の値） */
  session: string;
}

export interface Fixture {
  ctx: Context;
  webUrl: string;
  attemptId: string;
  candidate: Actor;
  grader: Actor;
}

/** 対象環境（dev）に接続し、この実行で使う候補者のメールアドレスを決める */
export async function setUp(): Promise<{ ctx: Context; candidateEmail: string }> {
  const ctx = await devContext();
  const candidateEmail = `e2e-cand-${Date.now()}-${randomBytes(3).toString("hex")}@example.com`;
  return { ctx, candidateEmail };
}

/** テスト用の候補者・採点者・受験を用意し、それぞれのセッションを作る */
export async function prepare(ctx: Context, candidateEmail: string): Promise<Fixture> {
  const examDir = fileURLToPath(new URL(`../../../exams/${EXAM_ID}`, import.meta.url));
  await publishExam(ctx.deps, await loadExamDir(examDir));

  const candidate = await registerUser(ctx.deps, {
    email: candidateEmail,
    // 採点者は使い回すため、担当一覧で前回の実行と区別できる名前にする
    name: `E2E 候補者 ${candidateEmail.split("@")[0]?.replace("e2e-cand-", "")}`,
    roles: ["candidate"],
  });
  const grader =
    (await findUserByEmail(ctx.deps, GRADER_EMAIL)) ??
    (await registerUser(ctx.deps, { email: GRADER_EMAIL, name: "E2E 採点者", roles: ["grader"] }));
  if (!grader.roles.includes("grader") || grader.disabled) {
    throw new Error(`${GRADER_EMAIL} が有効な採点者ではありません`);
  }

  const tomorrow = jstDate(new Date(Date.now() + 24 * 60 * 60 * 1000));
  const attempt = await issueAttempt(ctx.deps, {
    email: candidate.email,
    examId: EXAM_ID,
    deadline: tomorrow,
  });

  return {
    ctx,
    // ローカルの画面（npm run web:dev）で試す場合は PROVENIX_E2E_BASE_URL で指定する
    webUrl: process.env.PROVENIX_E2E_BASE_URL || ctx.outputs.WebUrl,
    attemptId: attempt.attemptId,
    candidate: { user: candidate, session: await sessionFor(ctx, candidate) },
    grader: { user: grader, session: await sessionFor(ctx, grader) },
  };
}

/**
 * 管理画面から受験を発行するテスト用。課題を投入し、候補者を登録する（受験は発行しない）。
 * 後片付けは tearDown（user:purge と同じ処理）で行う
 */
export async function prepareCandidate(ctx: Context, candidateEmail: string): Promise<UserProfile> {
  const examDir = fileURLToPath(new URL(`../../../exams/${EXAM_ID}`, import.meta.url));
  await publishExam(ctx.deps, await loadExamDir(examDir));
  return registerUser(ctx.deps, {
    email: candidateEmail,
    name: `E2E 候補者 ${candidateEmail.split("@")[0]?.replace("e2e-cand-", "")}`,
    roles: ["candidate"],
  });
}

export async function assignGrader(f: Fixture): Promise<void> {
  await assignGraders(f.ctx.deps, { attemptId: f.attemptId, graderEmails: [GRADER_EMAIL] });
}

export async function attemptStatus(f: Fixture): Promise<string | undefined> {
  return (await getAttemptBundle(f.ctx.deps, f.attemptId))?.attempt.status;
}

/**
 * 後片付け。テストが途中で失敗しても候補者のデータを残さないよう、
 * 受験を削除できる状態（取消・採点済み）まで進めてから、user:purge と同じ処理で削除する。
 */
export async function tearDown(ctx: Context, candidateEmail: string): Promise<void> {
  const errors: unknown[] = [];
  const candidate = await findUserByEmail(ctx.deps, candidateEmail);
  if (candidate) {
    try {
      await settleAttempts(ctx, candidate.sub);
      const deps = {
        ...ctx.deps,
        fileVersions: s3FileVersionStore(ctx.s3, ctx.outputs.SubmissionsBucket),
      };
      await executePurge(deps, await planPurge(deps, candidate.email));
    } catch (e) {
      errors.push(e);
    }
  }
  // この実行で作った、候補者・採点者のログインのセッションを消す
  try {
    await revokeSessions(ctx, [candidateEmail, GRADER_EMAIL]);
  } catch (e) {
    errors.push(e);
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, `E2E の後片付けに失敗しました（候補者: ${candidateEmail}）`);
  }
}

export interface StaffFixture {
  ctx: Context;
  webUrl: string;
  admin: Actor;
  grader: Actor;
}

/** 管理画面のテスト用。常設の管理者・採点者のセッションを作る */
export async function prepareStaff(ctx: Context): Promise<StaffFixture> {
  const admin = await findUserByEmail(ctx.deps, ADMIN_EMAIL);
  if (!admin?.roles.includes("admin") || admin.disabled) {
    throw new Error(
      `${ADMIN_EMAIL} が有効な管理者ではありません。npm run admin -- -e dev admin:add で登録してください`,
    );
  }
  let grader =
    (await findUserByEmail(ctx.deps, GRADER_EMAIL)) ??
    (await registerUser(ctx.deps, { email: GRADER_EMAIL, name: "E2E 採点者", roles: ["grader"] }));
  if (!grader.roles.includes("grader") || grader.disabled) {
    throw new Error(`${GRADER_EMAIL} が有効な採点者ではありません`);
  }
  // 前回の後片付けが途中で失敗して admin が残っていたら、外してから始める（テストで付与するため）
  if (grader.roles.includes("admin")) {
    grader = await removeRole(ctx.deps, { email: GRADER_EMAIL, role: "admin" });
  }
  return {
    ctx,
    webUrl: process.env.PROVENIX_E2E_BASE_URL || ctx.outputs.WebUrl,
    admin: { user: admin, session: await sessionFor(ctx, admin) },
    grader: { user: grader, session: await sessionFor(ctx, grader) },
  };
}

/**
 * 割り当てのない採点者のセッション（docs/design.md §15.4 の確認用）。採点者は削除できず、新しく作ると dev に
 * 残るため、常設の管理者（e2e-admin）にテストの間だけ採点者のロールを付ける（兼任できる。D10）。
 * 外すのは tearDownStaff
 */
export async function prepareUnassignedGrader(ctx: Context): Promise<Actor> {
  let user = await findUserByEmail(ctx.deps, ADMIN_EMAIL);
  if (!user?.roles.includes("admin") || user.disabled) {
    throw new Error(`${ADMIN_EMAIL} が有効な管理者ではありません`);
  }
  if (!user.roles.includes("grader")) {
    user = await addRole(ctx.deps, { email: ADMIN_EMAIL, role: "grader" });
  }
  return { user, session: await sessionFor(ctx, user) };
}

/**
 * 管理画面のテストの後片付け。採点者のロールを grader だけに戻し（テストで admin を付与するため）、
 * この実行で作った管理者・採点者のログインのセッションを消す
 */
export async function tearDownStaff(ctx: Context): Promise<void> {
  const errors: unknown[] = [];
  const grader = await findUserByEmail(ctx.deps, GRADER_EMAIL);
  if (grader?.roles.includes("admin")) {
    await removeRole(ctx.deps, { email: GRADER_EMAIL, role: "admin" }).catch((e) => errors.push(e));
  }
  // 割り当てのない採点者として使った管理者から、採点者のロールを外す（prepareUnassignedGrader）
  const admin = await findUserByEmail(ctx.deps, ADMIN_EMAIL);
  if (admin?.roles.includes("grader")) {
    await removeRole(ctx.deps, { email: ADMIN_EMAIL, role: "grader" }).catch((e) => errors.push(e));
  }
  await revokeSessions(ctx, [ADMIN_EMAIL, GRADER_EMAIL]).catch((e) => errors.push(e));
  if (errors.length > 0) throw new AggregateError(errors, "E2E の後片付けに失敗しました");
}

/** CSP の違反（ブラウザの securitypolicyviolation） */
export interface CspViolation {
  violatedDirective: string;
  blockedURI: string;
  sourceFile: string;
  lineNumber: number;
  /** 違反が起きた画面 */
  documentURI: string;
}

const CSP_BINDING = "__provenixCspViolation";

/**
 * ログインのセッションの Cookie を入れた状態で画面を開く（OTP のログインを経ない。docs/design.md §17.10）。
 *
 * CloudFront が付ける CSP（packages/infra/lib/web.ts）の違反も集め、後片付け（await using）のときに
 * 1 件でもあればテストを失敗にする（expect.soft）。画面の動きに出ない違反（画像・スタイルの読み込みが止められたなど）も
 * 見逃さないため。違反はその都度 Node 側に送る（ページを移動しても消えない）。
 * ローカルの SPA（PROVENIX_E2E_BASE_URL=http://localhost:5173）には CSP が付かないので、常に 0 件になる
 *
 * 同じく後片付けのときに、ログインの情報の置き場所を確かめる（docs/design.md §17.8）。
 * - Cookie はログインのセッションだけで、HttpOnly・Secure・SameSite=Strict（画面の JavaScript から読めない）
 * - localStorage・IndexedDB には何も無い
 * - sessionStorage（入力途中の回答の一時保存。§7.2）にセッション ID が無い
 */
export async function openPage(
  browser: Browser,
  webUrl: string,
  session: string,
  path: string,
): Promise<{ page: Page; [Symbol.asyncDispose]: () => Promise<void> }> {
  const context = await browser.newContext({ baseURL: webUrl });
  await context.addCookies([sessionCookie(webUrl, session)]);
  const violations: CspViolation[] = [];
  await context.exposeBinding(CSP_BINDING, (_source, v: CspViolation) => {
    violations.push(v);
  });
  await context.addInitScript((binding) => {
    document.addEventListener("securitypolicyviolation", (e) => {
      const report = (window as unknown as Record<string, (v: unknown) => void>)[binding];
      report?.({
        violatedDirective: e.violatedDirective,
        blockedURI: e.blockedURI,
        sourceFile: e.sourceFile,
        lineNumber: e.lineNumber,
        documentURI: e.documentURI,
      });
    });
  }, CSP_BINDING);
  let page: Page;
  try {
    page = await context.newPage();
    await page.goto(path);
  } catch (e) {
    // 開けなかったときも、作ったコンテキストを残さない
    await context.close();
    throw e;
  }
  // テストの終わりに、CSP の違反を確かめてからコンテキストを閉じる（await using）
  return {
    page,
    [Symbol.asyncDispose]: async () => {
      try {
        // 違反の通知は非同期に届くため、開いている画面のイベントを処理し終えるまで待つ
        await Promise.all(
          context
            .pages()
            .map((p) =>
              p.evaluate(() => new Promise((r) => setTimeout(r, 50))).catch(() => undefined),
            ),
        );
        // 後片付けでは例外を投げない（テスト本体も失敗していると、SuppressedError にまとめられて
        // どちらの内容も報告に出なくなる）。soft で記録し、本体の失敗と違反の両方を報告に出す
        expect.soft(violations.map(formatCspViolation), "CSP の違反が無いこと").toEqual([]);
        // 開いている画面だけでなく、コンテキストで開いたすべてのオリジン（閉じた画面も含む）をまとめて読む
        // indexedDB: true のとき、結果の origins に indexedDB が入る（型の定義には無いので、ここで補う）
        const state = (await context.storageState({
          indexedDB: true,
        })) as StorageStateWithIndexedDB;
        const host = new URL(webUrl).hostname;
        expect
          .soft(
            {
              cookies: state.cookies
                .filter((c) => !(c.name === SESSION_COOKIE && c.domain === host))
                .map((c) => `${c.domain} ${c.name}`),
              sessionCookie: state.cookies
                .filter((c) => c.name === SESSION_COOKIE)
                .map((c) => `${c.httpOnly} ${c.secure} ${c.sameSite} ${c.path} ${c.expires}`),
              localStorage: state.origins.flatMap((o) =>
                o.localStorage.map((e) => `${o.origin} ${e.name}`),
              ),
              indexedDB: state.origins.flatMap((o) =>
                (o.indexedDB ?? []).map((d) => `${o.origin} ${d.name}`),
              ),
            },
            "Cookie はログインのセッション（HttpOnly・Secure・SameSite=Strict・期限なし）だけで、localStorage・IndexedDB に何も無いこと",
          )
          .toEqual({
            cookies: [],
            // ログアウトしたテストでは Cookie が消えている
            sessionCookie: state.cookies.some((c) => c.name === SESSION_COOKIE)
              ? ["true true Strict / -1"]
              : [],
            localStorage: [],
            indexedDB: [],
          });
        // 入力途中の回答の一時保存（sessionStorage）に、セッション ID を置かない
        const leaked = await Promise.all(
          context
            .pages()
            .map((p) =>
              p
                .evaluate(
                  (id) => Object.values(sessionStorage).some((v) => v.includes(id)),
                  session,
                )
                .catch(() => false),
            ),
        );
        expect.soft(leaked.includes(true), "sessionStorage にセッション ID が無いこと").toBe(false);
      } finally {
        await context.close();
      }
    },
  };
}

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
type StorageStateWithIndexedDB = Omit<StorageState, "origins"> & {
  origins: (StorageState["origins"][number] & { indexedDB?: { name: string }[] })[];
};

/** 違反した項目・読み込もうとしたもの（Chromium はインラインなら inline、eval なら eval）・画面 */
export function formatCspViolation(v: CspViolation): string {
  const source = v.sourceFile ? ` / ${v.sourceFile}:${v.lineNumber}` : "";
  return `${v.violatedDirective}: ${v.blockedURI}（${v.documentURI}${source}）`;
}

/** ブラウザに入れるセッションの Cookie（サーバーが付けるのと同じ属性。docs/design.md §17.4） */
export function sessionCookie(webUrl: string, id: string) {
  return {
    name: SESSION_COOKIE,
    value: id,
    // url を指定すると、Domain を持たない（そのホストだけの）Cookie になる。__Host- の条件
    url: new URL("/", webUrl).toString(),
    httpOnly: true,
    secure: true,
    sameSite: "Strict" as const,
  };
}

/** この実行（このワーカー）で作ったセッション。後片付けで、利用者ごとに消す */
const issued: { id: string; email: string }[] = [];

const sessions = (ctx: Context, now?: () => Date) =>
  dynamoSessionStore({ ddb: ctx.deps.ddb, tableName: ctx.deps.tableName, now });

/** この実行で作った、指定した利用者のセッションを消す */
async function revokeSessions(ctx: Context, emails: string[]): Promise<void> {
  const store = sessions(ctx);
  for (const s of issued.filter((i) => emails.includes(i.email))) {
    await store.delete(s.id);
    issued.splice(issued.indexOf(s), 1);
  }
}

/** セッションを消す（ログアウトしたのと同じ。テストで、セッションが使えなくなったときの動きを確かめる） */
export async function deleteSession(ctx: Context, id: string): Promise<void> {
  await sessions(ctx).delete(id);
}

/** セッションがまだ使えるか */
export async function sessionUsable(ctx: Context, id: string): Promise<boolean> {
  return (await sessions(ctx).get(id)) !== undefined;
}

async function settleAttempts(ctx: Context, candidateSub: string): Promise<void> {
  const grader = await findUserByEmail(ctx.deps, GRADER_EMAIL);
  for (const attempt of await listAttemptsByCandidate(ctx.deps, candidateSub)) {
    const status = effectiveStatus(attempt, new Date());
    if (status === "NOT_STARTED" || status === "IN_PROGRESS") {
      await cancelAttempt(ctx.deps, { attemptId: attempt.attemptId });
      continue;
    }
    if (status === "SUBMITTED") {
      await assignGraders(ctx.deps, {
        attemptId: attempt.attemptId,
        graderEmails: [GRADER_EMAIL],
      });
    }
    if (status === "SUBMITTED" || status === "GRADING") {
      const bundle = await getAttemptBundle(ctx.deps, attempt.attemptId);
      // 確定はすべての問題に評価があるときだけできる（docs/design.md §15.3）。いちばん低い評価を付ける
      const exam = await getAttemptExam(ctx.deps, attempt);
      const items = Object.fromEntries(questionsOf(exam).map((q) => [q.qid, { level: 1 }]));
      for (const a of bundle?.assignments ?? []) {
        if (a.status === "DONE") continue;
        if (a.graderSub !== grader?.sub) {
          throw new Error(`E2E 以外の採点者が割り当てられています: ${attempt.attemptId}`);
        }
        const grade = bundle?.grades.find((g) => g.graderSub === a.graderSub);
        const saved = await saveGrade(ctx.deps, {
          attemptId: attempt.attemptId,
          graderSub: a.graderSub,
          items,
          overallComment: "E2E の後片付け",
          version: grade?.version ?? 0,
        });
        await finalizeGrade(ctx.deps, {
          attemptId: attempt.attemptId,
          graderSub: a.graderSub,
          version: saved.version,
        });
      }
    }
  }
  // 削除できない状態のまま残っていれば、原因の受験がわかるように止める
  for (const attempt of await listAttemptsByCandidate(ctx.deps, candidateSub)) {
    const status = effectiveStatus(attempt, new Date());
    if (!["GRADED", "CANCELED", "EXPIRED"].includes(status)) {
      throw new Error(`受験 ${attempt.attemptId} を削除できる状態にできませんでした（${status}）`);
    }
  }
}

/** E2E は dev のみ。prod に向けて実行されないよう、環境名を固定する */
export async function devContext(): Promise<Context> {
  const ctx = await createContext("dev");
  if (ctx.env !== "dev") throw new Error("E2E テストは dev 環境でのみ実行できます");
  return ctx;
}

/**
 * ログインのセッションを作る（パスコードのログインの代わり。docs/design.md §17.10）。
 * グループは、ログインのときと同じく Cognito のグループを読む（既定）。groups で決めることもできる。
 * loginAgoMs を指定すると、その時間だけ前にログインしたセッションにする（8 時間を過ぎたときの確認）
 */
export async function sessionFor(
  ctx: Context,
  user: UserProfile,
  opts: { groups?: Role[]; loginAgoMs?: number } = {},
): Promise<string> {
  const groups = opts.groups ?? (await cognitoGroups(ctx, user.email));
  const ago = opts.loginAgoMs;
  const at = ago ? () => new Date(Date.now() - ago) : undefined;
  const { id } = await sessions(ctx, at).create({ sub: user.sub, groups });
  issued.push({ id, email: user.email });
  return id;
}

/** ログインから 8 時間を過ぎたセッション */
export const expiredSessionFor = (ctx: Context, user: UserProfile) =>
  sessionFor(ctx, user, { loginAgoMs: SESSION_MAX_MS + 60_000 });

async function cognitoGroups(ctx: Context, email: string): Promise<Role[]> {
  const res = await ctx.deps.cognito.send(
    new AdminListGroupsForUserCommand({ UserPoolId: ctx.deps.userPoolId, Username: email }),
  );
  return (res.Groups ?? []).map((g) => g.GroupName).filter(isRole);
}

/** 提出用の小さな zip（無圧縮・1 ファイル）。サーバーは先頭のマジックナンバーで検証する */
export function tinyZip(name: string, content: string): Buffer {
  const data = Buffer.from(content);
  const file = Buffer.from(name);
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(file.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(file.length, 28);
  const centralOffset = local.length + file.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + file.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, file, data, central, file, end]);
}

/** 後片付けをすべて実行し、失敗があれば全部の理由をまとめて投げる（最初の 1 件だけにしない） */
export async function settleAll(tasks: Promise<unknown>[]): Promise<void> {
  const reasons = (await Promise.allSettled(tasks))
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r) => r.reason);
  if (reasons.length > 0) throw new AggregateError(reasons, "E2E の後片付けに失敗しました");
}
