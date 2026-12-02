import { timingSafeEqual } from "node:crypto";
import { getUserBySub, type UserProfile } from "@haccoli/core";
import { REQUEST_HEADER, type Role, SESSION_COOKIE } from "@haccoli/shared";
import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { BaseApiDeps } from "./deps.js";
import { ApiError, forbidden, notFound, unauthorized } from "./errors.js";

/** 認可済みの利用者。プロフィールは DynamoDB を正とする（docs/design.md §4.3） */
export interface AuthUser {
  sub: string;
  name: string;
  /** ログイン時のグループと DynamoDB の roles の両方にあるロール（§14.3・§17.5） */
  roles: Role[];
}

export interface AppEnv {
  Variables: { user: AuthUser };
}

/** CloudFront がオリジンへの要求に付ける秘密のヘッダー（§17.4） */
export const ORIGIN_HEADER = "X-Haccoli-Origin";

/** ログインの API。Cookie のセッションを求めない（§17.2） */
export const AUTH_PATH_PREFIX = "/api/auth/";

export const accountUnavailable = () =>
  new ApiError(
    401,
    "ACCOUNT_UNAVAILABLE",
    "このアカウントは使えません。管理者に確認してください。",
  );

function sameSecret(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * CloudFront を通った要求だけを受け付ける（§17.4）。API Gateway の既定エンドポイント（execute-api）に
 * 直接来た要求には秘密のヘッダーが無いため 403 にする。ログインの API も含め、すべての要求で確かめる
 */
export function requireOrigin(secret: string): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!sameSecret(c.req.header(ORIGIN_HEADER), secret)) throw forbidden();
    await next();
  };
}

/**
 * CSRF の対策（§17.6）。GET・HEAD 以外の要求には、ログインの API も含めて独自のヘッダーを求める。
 * 独自のヘッダーは、ほかのオリジンからは CORS の事前確認なしに付けられず、API は CORS を許していない
 */
export function requireRequestHeader(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const method = c.req.method;
    if (method !== "GET" && method !== "HEAD" && c.req.header(REQUEST_HEADER) !== "1") {
      throw forbidden();
    }
    await next();
  };
}

export const sessionIdOf = (c: Context) => getCookie(c, SESSION_COOKIE);

/** ログイン時のグループと DynamoDB の roles の両方にあるロール（§14.3） */
export function effectiveRoles(profile: UserProfile, groups: readonly string[]): Role[] {
  return profile.roles.filter((r) => groups.includes(r));
}

/**
 * 全 API 共通の認証（§17.5）。ログインの API（/api/auth/*）を除き、次を確かめる。
 * - Cookie のセッションがあり、期限（ログインから 8 時間）を過ぎていないこと。無ければ 401
 * - DynamoDB に登録済みで無効化されていないこと、ログイン時のグループと roles の両方にあるロールを
 *   1 つ以上持つこと。そろわなければセッションを消して 401（ACCOUNT_UNAVAILABLE）。
 *   ロールの付与は次のログインから、削除・無効化は DynamoDB を変えた時点で有効になる
 */
export function authenticate(
  deps: Pick<BaseApiDeps, "ddb" | "tableName" | "sessions">,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (c.req.path.startsWith(AUTH_PATH_PREFIX)) return next();
    const id = sessionIdOf(c);
    if (!id) throw unauthorized();
    const session = await deps.sessions.get(id);
    if (!session) throw unauthorized();

    const profile = await getUserBySub(deps, session.sub);
    const roles = profile && !profile.disabled ? effectiveRoles(profile, session.groups) : [];
    if (!profile || roles.length === 0) {
      await deps.sessions.delete(id);
      throw accountUnavailable();
    }

    c.set("user", { sub: profile.sub, name: profile.name, roles });
    await next();
  };
}

/** ルート単位のロール認可 */
export function requireRole(role: Role): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!c.get("user").roles.includes(role)) throw forbidden();
    await next();
  };
}

/**
 * リソース単位の認可（IDOR 対策）。他人のリソースは存在自体を知られないよう 404 を返す。
 * 候補者は自分の受験、採点者は自分に割り当てられた受験のみアクセス可能（Step 3 以降で使用）。
 */
export function ensureOwned(ownerSubs: string | readonly string[], user: AuthUser): void {
  const owners = typeof ownerSubs === "string" ? [ownerSubs] : ownerSubs;
  if (!owners.includes(user.sub)) throw notFound();
}
