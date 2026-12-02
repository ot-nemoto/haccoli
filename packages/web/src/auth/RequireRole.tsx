import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router";
import { useAuth } from "./AuthContext.js";
import { ROLE_ROUTES, type ScreenRole } from "./roles.js";
import { isUsable } from "./session.js";

/**
 * ロールに応じた画面ガード。未ログイン・期限切れ（更新もできない）・ロール不一致はログイン画面へ戻す。
 * アクセストークンが切れていても、ログインから 8 時間以内なら通す（API の呼び出しで更新する。§4.2）
 */
export function RequireRole(props: { userRole: ScreenRole; children: ReactNode }) {
  const { session } = useAuth();
  const location = useLocation();
  const routes = ROLE_ROUTES[props.userRole];
  if (!session || !isUsable(session) || session.role !== props.userRole) {
    // ログイン後に元の画面へ戻れるよう遷移元を渡す。使えなくなったセッションなら、期限切れを知らせる
    const expired = session !== undefined && !isUsable(session);
    return (
      <Navigate
        to={routes.login}
        replace
        state={{ from: location.pathname, ...(expired ? { reason: "expired" } : {}) }}
      />
    );
  }
  return <>{props.children}</>;
}
