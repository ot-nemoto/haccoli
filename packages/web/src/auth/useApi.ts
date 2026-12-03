import { useCallback } from "react";
import { useLocation, useNavigate } from "react-router";
import { ApiError, apiFetch } from "../api.js";
import { useAuth } from "./AuthContext.js";
import { reasonOf } from "./loginReason.js";
import { ROLE_ROUTES, screenOfPath } from "./roles.js";

/**
 * ログイン中の利用者として API を呼ぶ（docs/design.md §17.8）。401（ログインから 8 時間を過ぎた・ログアウトした・
 * 使えないアカウント）なら未ログインにしてこの画面のログイン画面へ移り、ログイン後に元の画面へ戻れるよう遷移元を渡す
 */
export function useApi() {
  const { forget } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  return useCallback(
    async <T>(path: string, init?: RequestInit, read?: "json" | "blob"): Promise<T> => {
      try {
        return await apiFetch<T>(path, init, read);
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) {
          // 使っている途中の 401 は、Cookie が無くなった（別のタブでログアウトした）ときも期限切れとして知らせる
          const reason = reasonOf(e) ?? "expired";
          forget(reason);
          navigate(ROLE_ROUTES[screenOfPath(location.pathname)].login, {
            replace: true,
            state: { from: location.pathname, reason },
          });
        }
        throw e;
      }
    },
    [forget, navigate, location.pathname],
  );
}
