import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canRefresh,
  clearSession,
  createSession,
  isExpired,
  isUsable,
  loadSession,
  needsRefresh,
  SESSION_MAX_MS,
  saveSession,
  withTokens,
} from "./session.js";

describe("session", () => {
  const me = { sub: "sub-1", name: "山田 太郎", roles: ["grader" as const, "admin" as const] };
  const tokens = { idToken: "i", accessToken: "a", expiresIn: 3600 };

  it("/me の結果とログインした画面のロールを保持し、期限を計算する", () => {
    const s = createSession(tokens, me, "grader", 0);
    expect(s.user).toEqual(me);
    expect(s.role).toBe("grader");
    expect(s.expiresAt).toBe(3_600_000);
  });

  it("/me の余分な項目は保持しない", () => {
    const s = createSession(tokens, { ...me, email: "x@example.com" } as typeof me, "grader", 0);
    expect(s.user).toEqual(me);
  });

  it("期限の 1 分前から期限切れ扱い", () => {
    const s = createSession(tokens, me, "grader", 0);
    expect(isExpired(s, 3_539_999)).toBe(false);
    expect(isExpired(s, 3_540_000)).toBe(true);
  });
});

/** テスト用の Storage（Node には sessionStorage・localStorage が無い） */
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    key: (i) => [...data.keys()][i] ?? null,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, String(v)),
    removeItem: (k) => void data.delete(k),
    clear: () => data.clear(),
  };
}

describe("セッションの保存先（docs/design.md §4.2：localStorage は使わない）", () => {
  let session: Storage;
  let local: Storage;
  beforeEach(() => {
    session = memoryStorage();
    local = memoryStorage();
    vi.stubGlobal("sessionStorage", session);
    vi.stubGlobal("localStorage", local);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const me = { sub: "sub-1", name: "山田 太郎", roles: ["candidate" as const] };
  const tokens = { idToken: "i", accessToken: "a", refreshToken: "r", expiresIn: 3600 };

  it("保存は sessionStorage にだけ書き、読み出し・削除も sessionStorage で行う", () => {
    const s = createSession(tokens, me, "candidate");
    saveSession(s);
    expect(session.length).toBe(1);
    expect(local.length).toBe(0);
    expect(loadSession()).toEqual(s);
    clearSession();
    expect(session.length).toBe(0);
    expect(loadSession()).toBeUndefined();
    expect(local.length).toBe(0);
  });

  it("localStorage にあるセッションは読まない", () => {
    local.setItem("haccoli.session", JSON.stringify(createSession(tokens, me, "candidate")));
    expect(loadSession()).toBeUndefined();
  });
});

describe("トークンの更新（docs/design.md §4.2）", () => {
  const me = { sub: "sub-1", name: "山田 太郎", roles: ["admin" as const] };
  const tokens = { idToken: "i", accessToken: "a", refreshToken: "r", expiresIn: 3600 };

  it("期限の 5 分前から更新する。更新できるのはログインから 8 時間まで", () => {
    const s = createSession(tokens, me, "admin", 0);
    expect(s.loginAt).toBe(0);
    expect(needsRefresh(s, 3_300_000 - 1)).toBe(false);
    expect(needsRefresh(s, 3_300_000)).toBe(true);
    expect(canRefresh(s, SESSION_MAX_MS - 1)).toBe(true);
    expect(canRefresh(s, SESSION_MAX_MS)).toBe(false);
    // リフレッシュトークン・ログインした時刻の無いセッションは更新しない
    expect(canRefresh({ ...s, tokens: { ...tokens, refreshToken: undefined } }, 0)).toBe(false);
    expect(canRefresh({ ...s, loginAt: undefined }, 0)).toBe(false);
  });

  it("使えるのは、アクセストークンが有効か、更新できるセッション（ガードとログイン画面で同じ判定。#94）", () => {
    const s = createSession(tokens, me, "admin", 0);
    // アクセストークンが有効
    expect(isUsable(s, 0)).toBe(true);
    // アクセストークンは切れたが、8 時間以内なら更新できる
    expect(isUsable(s, 3_540_000)).toBe(true);
    expect(isUsable(s, SESSION_MAX_MS - 1)).toBe(true);
    // 8 時間を過ぎた・更新できない形は使えない
    expect(isUsable(s, SESSION_MAX_MS)).toBe(false);
    expect(isUsable({ ...s, loginAt: undefined }, 3_540_000)).toBe(false);
    // 更新できない形でも、アクセストークンが有効なうちは使える
    expect(isUsable({ ...s, loginAt: undefined }, 0)).toBe(true);
  });

  it("更新したトークンでは、期限を延ばし、リフレッシュトークン・ログインした時刻は引き継ぐ", () => {
    const s = createSession(tokens, me, "admin", 0);
    const next = withTokens(s, { idToken: "i2", accessToken: "a2", expiresIn: 3600 }, 1_000_000);
    expect(next.tokens).toEqual({
      idToken: "i2",
      accessToken: "a2",
      refreshToken: "r",
      expiresIn: 3600,
    });
    expect(next.expiresAt).toBe(1_000_000 + 3_600_000);
    expect(next.loginAt).toBe(0);
  });
});

describe("読み込み直したときのセッション（docs/design.md §4.2）", () => {
  const me = { sub: "sub-1", name: "山田 太郎", roles: ["admin" as const] };
  const tokens = { idToken: "i", accessToken: "a", refreshToken: "r", expiresIn: 3600 };
  let store: Map<string, string>;
  beforeEach(() => {
    store = new Map();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("アクセストークンが切れていても、ログインから 8 時間以内なら読み込む。過ぎていれば読み込まない", () => {
    vi.useFakeTimers();
    saveSession(createSession(tokens, me, "admin", 0));
    vi.setSystemTime(2 * 60 * 60 * 1000);
    expect(loadSession()?.loginAt).toBe(0);
    vi.setSystemTime(SESSION_MAX_MS);
    expect(loadSession()).toBeUndefined();
  });
});
