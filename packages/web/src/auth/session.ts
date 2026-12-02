import type { MeResponse } from "@haccoli/shared";
import type { AuthTokens } from "./cognito.js";
import type { ScreenRole } from "./roles.js";

/** ログイン中の利用者。ロール・氏名は /api/me（サーバー側の登録情報）を正とする */
export type SessionUser = MeResponse;

export interface Session {
  tokens: AuthTokens;
  user: SessionUser;
  /** ログインした画面のロール（採点者と管理者を兼ねる人は、画面ごとにログインする。§14.2） */
  role: ScreenRole;
  /** アクセストークンの期限（エポックミリ秒） */
  expiresAt: number;
  /** ログインした時刻（エポックミリ秒）。ここから SESSION_MAX_MS でログインを終える（更新しない） */
  loginAt?: number;
}

/** ログインから再ログイン（パスコードの入力）までの上限（docs/design.md §4.2）。リフレッシュトークンの期限と同じ */
export const SESSION_MAX_MS = 8 * 60 * 60 * 1000;
/** アクセストークンの期限がこれより近ければ、API を呼ぶ前に更新する */
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;

// ブラウザ（タブ）を閉じたら消える sessionStorage を使う。
// 再訪時は必ず OTP による再ログインとなる（要件）。localStorage は使わない。
const STORAGE_KEY = "haccoli.session";

export function createSession(
  tokens: AuthTokens,
  user: SessionUser,
  role: ScreenRole,
  now: number = Date.now(),
): Session {
  return {
    tokens,
    user: { sub: user.sub, name: user.name, roles: [...user.roles] },
    role,
    expiresAt: now + tokens.expiresIn * 1000,
    loginAt: now,
  };
}

/** アクセストークンの期限が近い（API を呼ぶ前に更新したい） */
export function needsRefresh(session: Session, now: number = Date.now()): boolean {
  return now >= session.expiresAt - REFRESH_MARGIN_MS;
}

/** リフレッシュトークンで更新できる（ログインから 8 時間以内。ログインした時刻を持たない古い形は更新しない） */
export function canRefresh(session: Session, now: number = Date.now()): boolean {
  return (
    Boolean(session.tokens.refreshToken) &&
    session.loginAt !== undefined &&
    now < session.loginAt + SESSION_MAX_MS
  );
}

/** 更新したトークンでセッションを作り直す（リフレッシュトークン・ログインした時刻は引き継ぐ） */
export function withTokens(
  session: Session,
  tokens: AuthTokens,
  now: number = Date.now(),
): Session {
  return {
    ...session,
    tokens: { ...tokens, refreshToken: tokens.refreshToken ?? session.tokens.refreshToken },
    expiresAt: now + tokens.expiresIn * 1000,
  };
}

export function isExpired(session: Session, now: number = Date.now()): boolean {
  // 期限直前のリクエスト失敗を避けるため 1 分の余裕を持たせる
  return now >= session.expiresAt - 60_000;
}

/**
 * 使えるセッション（アクセストークンが有効か、ログインから 8 時間以内で更新できる）。
 * 画面のガード・ログイン画面・読み込み直しで同じ判定を使う（判定が食い違うと、ガードとログイン画面の間で
 * リダイレクトが繰り返される。#94）
 */
export function isUsable(session: Session, now: number = Date.now()): boolean {
  return !isExpired(session, now) || canRefresh(session, now);
}

export function saveSession(session: Session): void {
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
}

export function loadSession(): Session | undefined {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return undefined;
    const session = JSON.parse(raw) as Session;
    // 旧形式（ロールが 1 つの形式など）のセッションは破棄して再ログインさせる
    if (!session.role || !Array.isArray(session.user?.roles)) return undefined;
    if (!session.user.roles.includes(session.role)) return undefined;
    // アクセストークンが切れていても、ログインから 8 時間以内なら次の呼び出しで更新する
    return isUsable(session) ? session : undefined;
  } catch {
    return undefined;
  }
}

export function clearSession(): void {
  sessionStorage.removeItem(STORAGE_KEY);
}
