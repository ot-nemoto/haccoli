import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { handle } from "@hono/aws-lambda";
import { StateError } from "@provenix/core";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { createBaseApp } from "./base.js";
import type { LoginService } from "./login.js";
import { restartLogin, retryCode } from "./login.js";
import {
  type FakeSessions,
  fakeLogin,
  fakeSessions,
  requestHeaders,
  TEST_ORIGIN_SECRET,
} from "./test-support.js";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "ap-northeast-1" }));
const ddbMock = mockClient(ddb);

let sessions: FakeSessions;
let login: LoginService;
const makeApp = () =>
  createApp({
    ddb,
    tableName: "table",
    sessions,
    originSecret: TEST_ORIGIN_SECRET,
    // テストごとに差し替えられるよう、呼ぶたびに今の login を使う
    login: { start: (e) => login.start(e), verify: (i) => login.verify(i) },
  });

const candidate = {
  PK: "USER#sub-c",
  SK: "PROFILE",
  type: "User",
  sub: "sub-c",
  email: "cand@example.com",
  name: "山田 太郎",
  role: "candidate",
  disabled: false,
  createdAt: "2026-11-19T00:00:00.000Z",
};

function call(path: string, sessionId?: string, init: RequestInit = {}) {
  const method = init.method ?? "GET";
  return makeApp().request(path, {
    ...init,
    headers: requestHeaders(sessionId, method, (init.headers ?? {}) as Record<string, string>),
  });
}

beforeEach(() => {
  ddbMock.reset();
  sessions = fakeSessions();
  login = fakeLogin();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("GET /api/me（Cookie のセッション。docs/design.md §17.5）", () => {
  beforeEach(() => {
    ddbMock.on(GetCommand).resolves({ Item: candidate });
  });

  it("DynamoDB のプロフィールからロールと氏名を返す（email は返さない）", async () => {
    const res = await call("/api/me", sessions.add("sub-c", ["candidate"]));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sub: "sub-c", name: "山田 太郎", roles: ["candidate"] });
    expect(ddbMock.commandCalls(GetCommand)[0]?.args[0].input.Key).toEqual({
      PK: "USER#sub-c",
      SK: "PROFILE",
    });
  });

  it("レスポンスは常に Cache-Control: no-store（エラー時も）", async () => {
    const sid = sessions.add("sub-c", ["candidate"]);
    expect((await call("/api/me", sid)).headers.get("Cache-Control")).toBe("no-store");
    expect((await call("/api/me")).headers.get("Cache-Control")).toBe("no-store");
  });

  it("ログには実パスとルートを出し、email・氏名・セッション ID は出さない", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const sid = sessions.add("sub-c", ["candidate"]);
    await call("/api/grader/attempts/a-1", sid);
    const line = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(line).toMatchObject({
      path: "/api/grader/attempts/a-1",
      route: "/api/grader/attempts/:attemptId",
      status: 403,
      sub: "sub-c",
    });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/cand@example\.com|山田/);
    expect(JSON.stringify(log.mock.calls)).not.toContain(sid);
  });

  it.each([
    ["成功", "/api/items/1", true, 200, "/api/items/:id"],
    ["ハンドラのエラー", "/api/items/conflict", true, 409, "/api/items/:id"],
    ["未ログイン", "/api/items/1", false, 401, "/api/items/:id"],
    ["無いルート", "/api/nope", true, 404, "/api/*"],
  ])(
    "要求のログの route は、要求されたルートのパターン（%s）",
    async (_, path, loggedIn, status, route) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const app = createBaseApp({
        ddb,
        tableName: "table",
        sessions,
        originSecret: TEST_ORIGIN_SECRET,
      });
      app.get("/items/:id", (c) => {
        if (c.req.param("id") === "conflict") throw new StateError("INVALID", "状態が違います");
        return c.json({});
      });
      const sid = loggedIn ? sessions.add("sub-c", ["candidate"]) : undefined;
      await app.request(path, { headers: requestHeaders(sid, "GET", {}) });
      const lines = log.mock.calls.map((a) => JSON.parse(String(a[0])));
      expect(lines.at(-1)).toMatchObject({ msg: "request", path, route, status });
      if (status === 409) expect(lines[0]).toMatchObject({ msg: "client_error", status, route });
    },
  );

  it("Cookie が無ければ 401（UNAUTHORIZED）", async () => {
    const res = await call("/api/me");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: { code: "UNAUTHORIZED", message: "認証が必要です" },
    });
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  it("セッションが無い（期限切れ・ログアウト済み）なら、Cookie を消して 401（SESSION_EXPIRED）", async () => {
    const res = await call("/api/me", "sid-unknown");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: {
        code: "SESSION_EXPIRED",
        message: "ログインの有効期限が切れました。再度ログインしてください。",
      },
    });
    expect(res.headers.get("Set-Cookie")).toMatch(/^__Host-provenix_session=; Max-Age=0; Path=\//);
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  it("未登録・無効化された利用者は、セッションを消して 401（ACCOUNT_UNAVAILABLE）", async () => {
    for (const item of [undefined, { ...candidate, disabled: true }]) {
      ddbMock.on(GetCommand).resolves({ Item: item });
      const sid = sessions.add("sub-c", ["candidate"]);
      const res = await call("/api/me", sid);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        error: {
          code: "ACCOUNT_UNAVAILABLE",
          message: "このアカウントは使えません。管理者に確認してください。",
        },
      });
      expect(sessions.deleted).toContain(sid);
      expect(await sessions.get(sid)).toBeUndefined();
      // 使えない Cookie をブラウザに残さない
      expect(res.headers.get("Set-Cookie")).toMatch(
        /^__Host-provenix_session=; Max-Age=0; Path=\//,
      );
    }
  });

  it("ログイン時のグループと DynamoDB のロールが重ならなければ、セッションを消して 401", async () => {
    const sid = sessions.add("sub-c", ["grader"]);
    const res = await call("/api/me", sid);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "ACCOUNT_UNAVAILABLE",
    );
    expect(sessions.deleted).toEqual([sid]);
  });

  describe("複数ロール（§14.3・§17.1）", () => {
    const staff = { ...candidate, role: undefined, roles: ["grader", "admin"] };

    it("ログイン時のグループと roles の両方にあるロールだけを返す", async () => {
      ddbMock.on(GetCommand).resolves({ Item: staff });
      const both = await call("/api/me", sessions.add("sub-c", ["grader", "admin"]));
      expect(((await both.json()) as { roles: string[] }).roles).toEqual(["grader", "admin"]);
      // 付与した後、まだログインし直していない（セッションのグループに無い）ロールは認めない
      const before = await call("/api/me", sessions.add("sub-c", ["grader"]));
      expect(((await before.json()) as { roles: string[] }).roles).toEqual(["grader"]);
    });

    it("roles から外したロールは、セッションのグループに残っていても認めない", async () => {
      ddbMock.on(GetCommand).resolves({ Item: { ...staff, roles: ["grader"] } });
      const res = await call("/api/me", sessions.add("sub-c", ["grader", "admin"]));
      expect(((await res.json()) as { roles: string[] }).roles).toEqual(["grader"]);
    });

    it("採点者を兼ねる管理者は、1 つのセッションで /grader/* を通過する", async () => {
      ddbMock.on(GetCommand).resolves({ Item: staff });
      const sid = sessions.add("sub-c", ["grader", "admin"]);
      expect((await call("/api/grader/nope", sid)).status).toBe(404);
      expect((await call("/api/candidate/attempts", sid)).status).toBe(403);
    });
  });

  it("想定外のエラーは詳細を隠して 500", async () => {
    ddbMock.on(GetCommand).rejects(new Error("secret detail"));
    const res = await call("/api/me", sessions.add("sub-c", ["candidate"]));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("secret detail");
  });
});

describe("CloudFront を通った要求だけを受け付ける（§17.4）", () => {
  it("秘密のヘッダーが無い・違えば、ログインの API も含めて 403", async () => {
    ddbMock.on(GetCommand).resolves({ Item: candidate });
    const sid = sessions.add("sub-c", ["candidate"]);
    for (const value of [undefined, "wrong", `${TEST_ORIGIN_SECRET}x`]) {
      const headers = requestHeaders(sid, "POST");
      if (value === undefined) delete headers["X-Provenix-Origin"];
      else headers["X-Provenix-Origin"] = value;
      const app = makeApp();
      expect((await app.request("/api/me", { headers })).status).toBe(403);
      const start = await app.request("/api/auth/start", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ email: "a@example.com" }),
      });
      expect(start.status).toBe(403);
    }
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });
});

describe("CSRF の対策（§17.6）", () => {
  it("GET・HEAD 以外は、ログインの API も含めて独自のヘッダーが無ければ 403", async () => {
    const start = vi.fn(async () => ({ challenge: "c" }));
    login = fakeLogin({ start });
    const sid = sessions.add("sub-c", ["candidate"]);
    for (const path of ["/api/auth/start", "/api/auth/verify", "/api/auth/logout", "/api/me"]) {
      const headers = requestHeaders(sid, "POST");
      delete headers["X-Provenix-Request"];
      const res = await makeApp().request(path, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ email: "a@example.com" }),
      });
      expect(res.status, path).toBe(403);
    }
    expect(start).not.toHaveBeenCalled();
    expect(sessions.deleted).toEqual([]);
  });

  it("値が 1 でなければ 403。GET は独自のヘッダーが無くても通る", async () => {
    ddbMock.on(GetCommand).resolves({ Item: candidate });
    const sid = sessions.add("sub-c", ["candidate"]);
    const headers = { ...requestHeaders(sid, "POST"), "X-Provenix-Request": "true" };
    expect((await makeApp().request("/api/auth/logout", { method: "POST", headers })).status).toBe(
      403,
    );
    expect((await call("/api/me", sid)).status).toBe(200);
  });
});

describe("ログインの API（§17.2）", () => {
  const post = (path: string, body: unknown, sessionId?: string) =>
    call(path, sessionId, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    });
  const verifyBody = {
    email: " Cand@Example.com ",
    code: "123456",
    challenge: "c-1",
    screen: "candidate",
  };

  it("start はメールアドレスを小文字にして Cognito に渡し、確認に使う値だけを返す", async () => {
    const start = vi.fn(async () => ({ challenge: "c-1" }));
    login = fakeLogin({ start });
    const res = await post("/api/auth/start", { email: " Cand@Example.COM " });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: "c-1" });
    expect(start).toHaveBeenCalledWith("cand@example.com");
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("start・verify は形の違う本文を 400 にする", async () => {
    expect((await post("/api/auth/start", {})).status).toBe(400);
    expect((await post("/api/auth/verify", { ...verifyBody, code: "12ab" })).status).toBe(400);
    expect((await post("/api/auth/verify", { ...verifyBody, screen: "root" })).status).toBe(400);
  });

  it("verify が成功したら、セッションを作り、HttpOnly・Secure・SameSite=Strict の Cookie で返す", async () => {
    ddbMock.on(GetCommand).resolves({ Item: candidate });
    const verify = vi.fn(async () => ({ sub: "sub-c", groups: ["candidate" as const] }));
    login = fakeLogin({ verify });
    const res = await post("/api/auth/verify", verifyBody);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sub: "sub-c", name: "山田 太郎", roles: ["candidate"] });
    expect(verify).toHaveBeenCalledWith({
      email: "cand@example.com",
      code: "123456",
      challenge: "c-1",
    });
    expect(sessions.created).toEqual([
      { id: expect.any(String), sub: "sub-c", groups: ["candidate"] },
    ]);
    const cookie = res.headers.get("Set-Cookie") ?? "";
    const id = sessions.created[0]?.id;
    expect(cookie).toBe(`__Host-provenix_session=${id}; Path=/; HttpOnly; Secure; SameSite=Strict`);
    // ブラウザを閉じたら消える（期限を付けない）
    expect(cookie).not.toMatch(/Max-Age|Expires/i);
  });

  it("ログインし直したときは、前のセッションを消してから作る", async () => {
    ddbMock.on(GetCommand).resolves({ Item: candidate });
    login = fakeLogin({ verify: async () => ({ sub: "sub-c", groups: ["candidate"] }) });
    const old = sessions.add("sub-c", ["candidate"]);
    const res = await post("/api/auth/verify", verifyBody, old);
    expect(res.status).toBe(200);
    expect(sessions.deleted).toEqual([old]);
    expect(await sessions.get(old)).toBeUndefined();
  });

  it("採点者と管理者を兼ねる人は、どちらの画面から入っても両方のロールを持つ", async () => {
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { ...candidate, role: undefined, roles: ["grader", "admin"] } });
    login = fakeLogin({ verify: async () => ({ sub: "sub-c", groups: ["grader", "admin"] }) });
    const res = await post("/api/auth/verify", { ...verifyBody, screen: "grader" });
    expect(((await res.json()) as { roles: string[] }).roles).toEqual(["grader", "admin"]);
  });

  it("ログインした画面のロールが無い・無効化・未登録なら 403 で、セッションを作らない", async () => {
    login = fakeLogin({ verify: async () => ({ sub: "sub-c", groups: ["candidate"] }) });
    const cases: [Record<string, unknown> | undefined, string][] = [
      [candidate, "grader"],
      [{ ...candidate, disabled: true }, "candidate"],
      [undefined, "candidate"],
    ];
    for (const [item, screen] of cases) {
      ddbMock.on(GetCommand).resolves({ Item: item });
      const res = await post("/api/auth/verify", { ...verifyBody, screen });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: { code: "FORBIDDEN", message: "このアカウントではこの画面にログインできません。" },
      });
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
    // Cognito のグループに無いロールは、登録情報にあっても使えない（付与の途中）
    ddbMock
      .on(GetCommand)
      .resolves({ Item: { ...candidate, role: undefined, roles: ["candidate"] } });
    login = fakeLogin({ verify: async () => ({ sub: "sub-c", groups: [] }) });
    expect((await post("/api/auth/verify", verifyBody)).status).toBe(403);
    expect(sessions.created).toEqual([]);
  });

  it("パスコードの誤り・期限切れは、画面が扱えるコードで返す", async () => {
    login = fakeLogin({
      verify: async () => {
        throw retryCode();
      },
    });
    const retry = await post("/api/auth/verify", verifyBody);
    expect(retry.status).toBe(400);
    expect(((await retry.json()) as { error: { code: string } }).error.code).toBe("LOGIN_RETRY");
    login = fakeLogin({
      verify: async () => {
        throw restartLogin();
      },
    });
    const restart = await post("/api/auth/verify", verifyBody);
    expect(((await restart.json()) as { error: { code: string } }).error.code).toBe(
      "LOGIN_RESTART",
    );
  });

  it("logout はセッションを消し、Cookie を消す。セッションが無くても成功する", async () => {
    const sid = sessions.add("sub-c", ["candidate"]);
    const res = await post("/api/auth/logout", {}, sid);
    expect(res.status).toBe(204);
    expect(sessions.deleted).toEqual([sid]);
    expect(res.headers.get("Set-Cookie")).toMatch(
      /^__Host-provenix_session=; Max-Age=0; Path=\/; HttpOnly; Secure; SameSite=Strict/,
    );
    expect((await post("/api/auth/logout", {})).status).toBe(204);
  });
});

describe("ロール別ルート", () => {
  it("候補者は /candidate/* を通過し（未実装ルートは 404）、/grader/* は 403", async () => {
    ddbMock.on(GetCommand).resolves({ Item: candidate });
    const sid = sessions.add("sub-c", ["candidate"]);
    expect((await call("/api/candidate/nope", sid)).status).toBe(404);
    expect((await call("/api/grader/assignments", sid)).status).toBe(403);
  });

  it("採点者は /grader/* を通過し、/candidate/* は 403", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { ...candidate, sub: "sub-g", role: "grader" },
    });
    const sid = sessions.add("sub-g", ["grader"]);
    expect((await call("/api/grader/nope", sid)).status).toBe(404);
    expect((await call("/api/candidate/attempts", sid)).status).toBe(403);
  });
});

describe("Lambda のイベント（HTTP API のペイロード v2）", () => {
  /** API Gateway（HTTP API）から Lambda に届くイベント。Cookie はヘッダーではなく cookies に入る */
  const lambdaEvent = (
    method: string,
    path: string,
    opts: { cookies?: string[]; body?: unknown } = {},
  ) =>
    ({
      version: "2.0",
      routeKey: "ANY /api/{proxy+}",
      rawPath: path,
      rawQueryString: "",
      cookies: opts.cookies,
      headers: {
        host: "example.cloudfront.net",
        "x-provenix-origin": TEST_ORIGIN_SECRET,
        ...(method === "GET" ? {} : { "x-provenix-request": "1" }),
        ...(opts.body ? { "content-type": "application/json" } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      isBase64Encoded: false,
      requestContext: {
        domainName: "example.cloudfront.net",
        http: { method, path, protocol: "HTTP/1.1", sourceIp: "127.0.0.1", userAgent: "t" },
        requestId: "r",
        routeKey: "ANY /api/{proxy+}",
        stage: "$default",
        time: "",
        timeEpoch: 0,
      },
    }) as unknown as Parameters<ReturnType<typeof handle>>[0];

  it("cookies のセッションで認証し、ログインの Set-Cookie は応答の cookies で返す", async () => {
    ddbMock.on(GetCommand).resolves({ Item: candidate });
    const handler = handle(makeApp());
    const sid = sessions.add("sub-c", ["candidate"]);
    const me = (await handler(
      lambdaEvent("GET", "/api/me", { cookies: [`other=1`, `__Host-provenix_session=${sid}`] }),
    )) as { statusCode: number };
    expect(me.statusCode).toBe(200);

    login = fakeLogin({ verify: async () => ({ sub: "sub-c", groups: ["candidate"] }) });
    const res = (await handler(
      lambdaEvent("POST", "/api/auth/verify", {
        body: { email: "cand@example.com", code: "123456", challenge: "c", screen: "candidate" },
      }),
    )) as { statusCode: number; cookies?: string[]; headers: Record<string, string> };
    expect(res.statusCode).toBe(200);
    expect(res.cookies).toEqual([
      `__Host-provenix_session=${sessions.created[0]?.id}; Path=/; HttpOnly; Secure; SameSite=Strict`,
    ]);
    expect(res.headers["set-cookie"]).toBeUndefined();
  });
});
