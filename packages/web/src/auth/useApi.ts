import { useCallback } from "react";
import { useLocation, useNavigate } from "react-router";
import { ApiError, apiFetch } from "../api.js";
import { useAuth } from "./AuthContext.js";
import { ROLE_ROUTES } from "./roles.js";
import { callWithSession } from "./tokenFlow.js";

/**
 * ログイン中の利用者として API を呼ぶ。アクセストークンの期限が近ければ、先にリフレッシュトークンで
 * 更新する（ログインから 8 時間まで。docs/design.md §4.2）。更新できずトークンも使えない場合は、
 * ログイン画面へ遷移し、ログイン後に元の画面へ戻れるよう遷移元を渡す。
 */
export function useApi() {
  const { session, signOut, refresh } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  return useCallback(
    async <T>(path: string, init?: RequestInit, read?: "json" | "blob"): Promise<T> =>
      callWithSession<T>({
        session,
        refresh,
        call: (accessToken) => apiFetch<T>(accessToken, path, init, read),
        toLogin: async () => {
          const login = session ? ROLE_ROUTES[session.role].login : "/login";
          await signOut();
          navigate(login, {
            replace: true,
            state: { from: location.pathname, reason: "expired" },
          });
        },
        isUnauthorized: (e) => e instanceof ApiError && e.status === 401,
        expired: () => new ApiError(401, "UNAUTHORIZED", "ログインの有効期限が切れました"),
      }),
    [session, refresh, signOut, navigate, location.pathname],
  );
}
