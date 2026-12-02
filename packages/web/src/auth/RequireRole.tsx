import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router";
import { useAuth } from "./AuthContext.js";
import { ROLE_ROUTES, type ScreenRole } from "./roles.js";

/**
 * ロールに応じた画面ガード（docs/design.md §17.8）。未ログイン・そのロールを持たない利用者は
 * その画面のログイン画面へ送る。ロールを持つかは /api/me の roles で決める（兼任者は両方の画面を使える）
 */
export function RequireRole(props: { userRole: ScreenRole; children: ReactNode }) {
  const { state, reload } = useAuth();
  const location = useLocation();
  const routes = ROLE_ROUTES[props.userRole];
  if (state.status === "loading") return <p className="content">読み込み中…</p>;
  if (state.status === "error") {
    return (
      <main className="card">
        <p role="alert" className="error">
          {state.message}
        </p>
        <button type="button" onClick={reload}>
          再読み込み
        </button>
      </main>
    );
  }
  if (state.status !== "signedIn" || !state.me.roles.includes(props.userRole)) {
    // ログイン後に元の画面へ戻れるよう遷移元を渡す
    return <Navigate to={routes.login} replace state={{ from: location.pathname }} />;
  }
  return <>{props.children}</>;
}
