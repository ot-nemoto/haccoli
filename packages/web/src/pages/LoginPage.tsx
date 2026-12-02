import { type FormEvent, useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router";
import { ApiError, messageOf, startLogin, verifyLogin } from "../api.js";
import { useAuth } from "../auth/AuthContext.js";
import { ROLE_ROUTES, type ScreenRole, safeReturnPath } from "../auth/roles.js";

type Step = { kind: "email" } | { kind: "code"; email: string; challenge: string };

/**
 * ログイン画面（docs/design.md §17.2・§17.8）。パスコードの送信と確認は API 経由で行い、
 * 成功するとサーバーがセッションの Cookie を付ける。画面はトークンを扱わない
 */
export function LoginPage(props: { userRole: ScreenRole }) {
  const { state, me, signIn } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const nav = location.state as { from?: unknown; reason?: string } | null;
  const returnTo = safeReturnPath(props.userRole, nav?.from);
  const routes = ROLE_ROUTES[props.userRole];

  const [step, setStep] = useState<Step>({ kind: "email" });
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  if (state.status === "loading") return <p className="content">読み込み中…</p>;
  // すでにこの画面のロールでログインしていれば、元の画面へ戻す
  if (me?.roles.includes(props.userRole)) return <Navigate to={returnTo} replace />;

  const onSubmitEmail = async (e: FormEvent) => {
    e.preventDefault();
    setError(undefined);
    setBusy(true);
    try {
      const normalized = email.trim().toLowerCase();
      const { challenge } = await startLogin(normalized);
      setStep({ kind: "code", email: normalized, challenge });
      setCode("");
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  const onSubmitCode = async (e: FormEvent) => {
    e.preventDefault();
    if (step.kind !== "code") return;
    setError(undefined);
    setBusy(true);
    try {
      const signedIn = await verifyLogin({
        email: step.email,
        code: code.trim(),
        challenge: step.challenge,
        screen: props.userRole,
      });
      signIn(signedIn);
      navigate(returnTo, { replace: true });
    } catch (err) {
      setError(messageOf(err));
      // パスコードの誤り（LOGIN_RETRY）・試行の上限は、そのまま入力し直せる。それ以外は最初から
      const code = err instanceof ApiError ? err.code : undefined;
      if (code !== "LOGIN_RETRY" && code !== "TOO_MANY_REQUESTS" && code !== "NETWORK") {
        setStep({ kind: "email" });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="card">
      <h1>{routes.label} ログイン</h1>
      {(nav?.reason === "expired" ||
        (state.status === "anonymous" && state.reason === "expired")) && (
        <p className="notice">
          ログインの有効期限が切れました。再度ログインしてください。
          {props.userRole === "candidate" && "入力途中の回答はこのタブに一時保存されています。"}
        </p>
      )}
      {(nav?.reason === "unavailable" ||
        (state.status === "anonymous" && state.reason === "unavailable")) && (
        <p className="notice">このアカウントは使えません。管理者に確認してください。</p>
      )}
      {me && (
        // ログインしているが、この画面のロールを持たない（例：採点者だけの人が管理画面を開いた）
        <p className="notice">
          {me.name} さんのアカウントでは、{routes.label}
          の画面を使えません。別のアカウントでログインしてください。
        </p>
      )}
      {step.kind === "email" ? (
        <form onSubmit={onSubmitEmail}>
          <p>登録されたメールアドレスを入力してください。パスコードをメールでお送りします。</p>
          <label>
            メールアドレス
            <input
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={busy}
            />
          </label>
          <button type="submit" disabled={busy}>
            {busy ? "送信中…" : "パスコードを送信"}
          </button>
        </form>
      ) : (
        <form onSubmit={onSubmitCode}>
          <p>
            {step.email}{" "}
            が登録済みの場合、パスコードを送信しました。メールに記載されたパスコードを入力してください。
          </p>
          <label>
            パスコード
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6,8}"
              required
              value={code}
              onChange={(e) => setCode(e.target.value)}
              disabled={busy}
            />
          </label>
          <button type="submit" disabled={busy}>
            {busy ? "確認中…" : "ログイン"}
          </button>
          <button
            type="button"
            className="link"
            disabled={busy}
            onClick={() => {
              setStep({ kind: "email" });
              setError(undefined);
            }}
          >
            メールアドレスを入力し直す
          </button>
        </form>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </main>
  );
}
