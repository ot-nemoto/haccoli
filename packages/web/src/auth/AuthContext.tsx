import type { MeResponse } from "@haccoli/shared";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { ApiError, getMe, logout } from "../api.js";

/**
 * ログインの状態（docs/design.md §17.8）。ログインのセッションは HttpOnly の Cookie にあり、画面からは読めない。
 * 起動時に /api/me を呼び、200 ならログイン中、401 なら未ログインとする。
 * Cookie はブラウザの中で共有されるため、新しいタブでもログインしたまま開ける
 */
export type AuthState =
  | { status: "loading" }
  | { status: "signedIn"; me: MeResponse }
  /**
   * reason はログイン画面で知らせること。expired：ログインから 8 時間を過ぎた・ログアウト済み（SESSION_EXPIRED）。
   * unavailable：無効化された・ロールが外れた（ACCOUNT_UNAVAILABLE）。Cookie が無かった（初めて開いた）ときは無し
   */
  | { status: "anonymous"; reason?: "expired" | "unavailable" }
  /** 通信の失敗などで、ログインしているかを確かめられなかった */
  | { status: "error"; message: string };

interface AuthContextValue {
  state: AuthState;
  /** ログインした利用者（ログイン中のときだけ） */
  me: MeResponse | undefined;
  /** ログインできた（POST /api/auth/verify の応答） */
  signIn: (me: MeResponse) => void;
  /** ログアウトする（サーバーのセッションと Cookie を消す） */
  signOut: () => Promise<void>;
  /** API が 401 を返した（期限切れ・ログアウト済み・使えないアカウント）。未ログインにする */
  forget: () => void;
  /** /api/me を呼び直す */
  reload: () => void;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

/** 401 の理由（ログイン画面で知らせる。docs/design.md §17.8） */
export function reasonOf(e: ApiError): "expired" | "unavailable" | undefined {
  if (e.code === "ACCOUNT_UNAVAILABLE") return "unavailable";
  if (e.code === "SESSION_EXPIRED") return "expired";
  return undefined;
}

export function AuthProvider(props: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    // 再読み込みのたびに呼び直す（attempt を変える）
    void attempt;
    let active = true;
    setState({ status: "loading" });
    getMe()
      .then((me) => active && setState({ status: "signedIn", me }))
      .catch((e: unknown) => {
        if (!active) return;
        if (e instanceof ApiError && e.status === 401) {
          setState({ status: "anonymous", reason: reasonOf(e) });
        } else setState({ status: "error", message: "ログインの状態を確かめられませんでした。" });
      });
    return () => {
      active = false;
    };
  }, [attempt]);

  const signIn = useCallback((me: MeResponse) => setState({ status: "signedIn", me }), []);
  const forget = useCallback(() => setState({ status: "anonymous" }), []);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  const signOut = useCallback(async () => {
    // 失敗しても画面は未ログインにする（セッションは 8 時間で使えなくなる）
    await logout().catch(() => undefined);
    setState({ status: "anonymous" });
  }, []);

  const value = useMemo(
    () => ({
      state,
      me: state.status === "signedIn" ? state.me : undefined,
      signIn,
      signOut,
      forget,
      reload,
    }),
    [state, signIn, signOut, forget, reload],
  );
  return <AuthContext.Provider value={value}>{props.children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("AuthProvider の外で useAuth が呼ばれました");
  return ctx;
}
