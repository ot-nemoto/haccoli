import { describe, expect, it, vi } from "vitest";
import { SESSION_MAX_MS, type Session } from "./session.js";
import { callWithSession, singleFlight } from "./tokenFlow.js";

const MIN = 60_000;
const NOW = 10 * 60 * MIN;
const session = (over: Partial<Session> = {}): Session => ({
  tokens: { idToken: "i", accessToken: "old", refreshToken: "r", expiresIn: 3600 },
  user: { sub: "s", name: "n", roles: ["admin"] },
  role: "admin",
  expiresAt: NOW + 30 * MIN,
  loginAt: NOW - 30 * MIN,
  ...over,
});
const refreshed = session({
  tokens: { idToken: "i2", accessToken: "new", refreshToken: "r", expiresIn: 3600 },
  expiresAt: NOW + 60 * MIN,
});

class Unauthorized extends Error {}

function run(
  s: Session | undefined,
  call: (token: string) => Promise<string>,
  refreshResult: Session | null = refreshed,
) {
  const refresh = vi.fn(async () => refreshResult ?? undefined);
  const toLogin = vi.fn(async () => undefined);
  const result = callWithSession({
    session: s,
    refresh,
    call,
    toLogin,
    isUnauthorized: (e) => e instanceof Unauthorized,
    expired: () => new Error("expired"),
    now: () => NOW,
  });
  return { result, refresh, toLogin };
}

describe("callWithSession（docs/design.md §4.2）", () => {
  it("期限が十分先なら、更新せずにそのまま呼ぶ", async () => {
    const call = vi.fn(async (t: string) => t);
    const { result, refresh } = run(session(), call);
    await expect(result).resolves.toBe("old");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("期限が 5 分以内なら、先に更新してから新しいトークンで呼ぶ", async () => {
    const call = vi.fn(async (t: string) => t);
    const { result, refresh } = run(session({ expiresAt: NOW + 4 * MIN }), call);
    await expect(result).resolves.toBe("new");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("アクセストークンが切れていても、ログインから 8 時間以内なら更新して呼ぶ", async () => {
    const call = vi.fn(async (t: string) => t);
    const { result, toLogin } = run(session({ expiresAt: NOW - 30 * MIN }), call);
    await expect(result).resolves.toBe("new");
    expect(toLogin).not.toHaveBeenCalled();
  });

  it("ログインから 8 時間を過ぎていれば更新せず、切れていればログイン画面へ移る", async () => {
    const call = vi.fn(async (t: string) => t);
    const { result, refresh, toLogin } = run(
      session({ expiresAt: NOW - MIN, loginAt: NOW - SESSION_MAX_MS }),
      call,
    );
    await expect(result).rejects.toThrow("expired");
    expect(refresh).not.toHaveBeenCalled();
    expect(toLogin).toHaveBeenCalledTimes(1);
    expect(call).not.toHaveBeenCalled();
  });

  it("更新に失敗しても、まだ使えるトークンならそのまま呼ぶ。使えなければログイン画面へ", async () => {
    const call = vi.fn(async (t: string) => t);
    const near = run(session({ expiresAt: NOW + 4 * MIN }), call, null);
    await expect(near.result).resolves.toBe("old");
    const gone = run(session({ expiresAt: NOW - MIN }), call, null);
    await expect(gone.result).rejects.toThrow("expired");
    expect(gone.toLogin).toHaveBeenCalledTimes(1);
  });

  it("更新が通信のエラーなら、ログアウトさせない（まだ使えるトークンはそのまま使い、切れていればエラーを投げる）", async () => {
    const call = vi.fn(async (t: string) => t);
    const offline = async () => {
      throw new TypeError("Failed to fetch");
    };
    const make = (s: Session) => {
      const toLogin = vi.fn(async () => undefined);
      const result = callWithSession({
        session: s,
        refresh: offline,
        call,
        toLogin,
        isUnauthorized: (e) => e instanceof Unauthorized,
        expired: () => new Error("expired"),
        now: () => NOW,
      });
      return { result, toLogin };
    };
    const near = make(session({ expiresAt: NOW + 4 * MIN }));
    await expect(near.result).resolves.toBe("old");
    const gone = make(session({ expiresAt: NOW - MIN }));
    await expect(gone.result).rejects.toThrow("Failed to fetch");
    expect(gone.toLogin).not.toHaveBeenCalled();
  });

  it("401 なら 1 回だけ更新して呼び直す。呼び直しも 401 ならログイン画面へ", async () => {
    const once = vi.fn(async (t: string) => {
      if (t === "old") throw new Unauthorized();
      return t;
    });
    const ok = run(session(), once);
    await expect(ok.result).resolves.toBe("new");
    expect(ok.refresh).toHaveBeenCalledTimes(1);

    const always = vi.fn(async () => {
      throw new Unauthorized();
    });
    const ng = run(session(), always);
    await expect(ng.result).rejects.toThrow("expired");
    expect(always).toHaveBeenCalledTimes(2);
    expect(ng.refresh).toHaveBeenCalledTimes(1);
    expect(ng.toLogin).toHaveBeenCalledTimes(1);
  });

  it("401 以外のエラーは、更新せずにそのまま投げる", async () => {
    const call = vi.fn(async () => {
      throw new Error("500");
    });
    const { result, refresh } = run(session(), call);
    await expect(result).rejects.toThrow("500");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("ログインしていなければ、ログイン画面へ移る", async () => {
    const call = vi.fn(async (t: string) => t);
    const { result, toLogin } = run(undefined, call);
    await expect(result).rejects.toThrow("expired");
    expect(toLogin).toHaveBeenCalledTimes(1);
  });
});

describe("singleFlight", () => {
  it("同時の呼び出しは 1 回にまとめ、終わったら次はまた実行する", async () => {
    let resolve: (v: number) => void = () => undefined;
    const fn = vi.fn(() => new Promise<number>((r) => (resolve = r)));
    const f = singleFlight(fn);
    const a = f();
    const b = f();
    resolve(1);
    await expect(Promise.all([a, b])).resolves.toEqual([1, 1]);
    expect(fn).toHaveBeenCalledTimes(1);
    const c = f();
    resolve(2);
    await expect(c).resolves.toBe(2);
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
