import { getUserBySub, normalizeEmail } from "@provenix/core";
import { type LoginStartResponse, type MeResponse, SESSION_COOKIE } from "@provenix/shared";
import { loginStartRequestSchema, loginVerifyRequestSchema } from "@provenix/shared/schemas";
import { Hono } from "hono";
import { setCookie } from "hono/cookie";
import {
  type AppEnv,
  clearSessionCookie,
  effectiveRoles,
  SESSION_COOKIE_OPTIONS,
  sessionIdOf,
} from "./auth.js";
import type { ApiDeps } from "./deps.js";
import { ApiError, invalidRequest } from "./errors.js";

const wrongScreen = () =>
  new ApiError(403, "FORBIDDEN", "このアカウントではこの画面にログインできません。");

/**
 * ログインの API（docs/design.md §17.2・§17.7）。Cookie のセッションを求めない（authenticate が通す）。
 * CloudFront の秘密のヘッダーと、書き込みの要求の独自のヘッダー（CSRF の対策）は、ほかの API と同じく求める
 */
export function authRoutes(deps: ApiDeps) {
  const app = new Hono<AppEnv>();

  app.post("/start", async (c) => {
    const parsed = loginStartRequestSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) throw invalidRequest(parsed.error);
    // 未登録のメールアドレスでも同じ応答になる（Cognito のユーザー存在エラー防止。§4.2）
    const result = await deps.login.start(normalizeEmail(parsed.data.email));
    return c.json<LoginStartResponse>(result);
  });

  app.post("/verify", async (c) => {
    const parsed = loginVerifyRequestSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) throw invalidRequest(parsed.error);
    const { code, challenge, screen } = parsed.data;
    const { sub, groups } = await deps.login.verify({
      email: normalizeEmail(parsed.data.email),
      code,
      challenge,
    });

    // 無効化されていないこと、ログインした画面のロールを（グループと roles の両方に）持つこと
    const profile = await getUserBySub(deps, sub);
    const roles = profile && !profile.disabled ? effectiveRoles(profile, groups) : [];
    if (!profile || !roles.includes(screen)) throw wrongScreen();

    // 同じブラウザでログインし直したときは、前のセッションをサーバー側に残さない
    const previous = sessionIdOf(c);
    if (previous) await deps.sessions.delete(previous);
    const { id } = await deps.sessions.create({ sub, groups });
    setCookie(c, SESSION_COOKIE, id, SESSION_COOKIE_OPTIONS);
    return c.json<MeResponse>({ sub, name: profile.name, roles });
  });

  app.post("/logout", async (c) => {
    const id = sessionIdOf(c);
    if (id) await deps.sessions.delete(id);
    clearSessionCookie(c);
    return c.body(null, 204);
  });

  return app;
}
