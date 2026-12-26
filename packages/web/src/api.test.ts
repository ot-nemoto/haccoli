import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, apiFetch, logout, verifyLogin } from "./api.js";

function mockFetch(impl: () => Promise<Response>) {
  const fn = vi.fn(impl);
  vi.stubGlobal("fetch", fn);
  return fn;
}

const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );

const initOf = (fetch: ReturnType<typeof mockFetch>, i = 0) =>
  fetch.mock.calls[i] as unknown as [string, RequestInit];

describe("apiFetch（docs/design.md §17.4・§17.6）", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("/api 配下を同じオリジンの Cookie 付きで呼び、トークンは付けない", async () => {
    const fetch = mockFetch(() => json(200, { sub: "s", name: "n", roles: ["candidate"] }));
    await expect(apiFetch("/me")).resolves.toEqual({ sub: "s", name: "n", roles: ["candidate"] });
    const [url, init] = initOf(fetch);
    expect(url).toBe("/api/me");
    expect(init.credentials).toBe("same-origin");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    // GET には CSRF のヘッダーを付けない
    expect(headers["X-Provenix-Request"]).toBeUndefined();
  });

  it("書き込みの要求には CSRF の対策の独自のヘッダーを付ける", async () => {
    const fetch = mockFetch(() => json(200, {}));
    for (const method of ["POST", "PUT", "DELETE", "put"]) {
      await apiFetch("/x", { method, body: "{}" });
    }
    for (const [, init] of fetch.mock.calls as unknown as [string, RequestInit][]) {
      expect((init.headers as Record<string, string>)["X-Provenix-Request"]).toBe("1");
    }
  });

  it("ログイン・ログアウトも独自のヘッダーを付けて POST する。204 は本文なし", async () => {
    const fetch = mockFetch(() => Promise.resolve(new Response(null, { status: 204 })));
    await expect(logout()).resolves.toBeUndefined();
    const [url, init] = initOf(fetch);
    expect(url).toBe("/api/auth/logout");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["X-Provenix-Request"]).toBe("1");

    const login = mockFetch(() => json(200, { sub: "s", name: "n", roles: ["admin"] }));
    await verifyLogin({ email: "a@example.com", code: "123456", challenge: "c", screen: "admin" });
    const [vurl, vinit] = initOf(login);
    expect(vurl).toBe("/api/auth/verify");
    expect(JSON.parse(String(vinit.body))).toEqual({
      email: "a@example.com",
      code: "123456",
      challenge: "c",
      screen: "admin",
    });
  });

  it("API のエラー本文の code / message を使う", async () => {
    mockFetch(() => json(401, { error: { code: "ACCOUNT_UNAVAILABLE", message: "使えません" } }));
    await expect(apiFetch("/me")).rejects.toMatchObject({
      status: 401,
      code: "ACCOUNT_UNAVAILABLE",
      message: "使えません",
    });
  });

  it("本文の無い 401 は UNAUTHORIZED", async () => {
    mockFetch(() => Promise.resolve(new Response("", { status: 401 })));
    await expect(apiFetch("/me")).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });
  });

  it("blob で読むときは、本文をそのまま返す（BOM を残す）。エラーは JSON と同じく扱う", async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
    mockFetch(() => Promise.resolve(new Response(bytes, { status: 200 })));
    const blob = await apiFetch<Blob>("/admin/exams/ex/results.csv", {}, "blob");
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([0xef, 0xbb, 0xbf, 0x61]);

    mockFetch(() => json(404, { error: { code: "NOT_FOUND", message: "課題が見つかりません" } }));
    await expect(apiFetch("/admin/exams/x/results.csv", {}, "blob")).rejects.toMatchObject({
      status: 404,
      message: "課題が見つかりません",
    });
  });

  it("JSON 以外のエラー本文は INTERNAL", async () => {
    mockFetch(() => Promise.resolve(new Response("<html>", { status: 502 })));
    await expect(apiFetch("/me")).rejects.toMatchObject({ status: 502, code: "INTERNAL" });
  });

  it("通信失敗は NETWORK", async () => {
    mockFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    const err = await apiFetch("/me").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 0, code: "NETWORK" });
  });
});
