import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";
import { getMe } from "../api.js";
import type { RuntimeConfig } from "../config.js";
import { type AuthTokens, refreshTokens, revokeToken } from "./cognito.js";
import type { ScreenRole } from "./roles.js";
import {
  canRefresh,
  clearSession,
  createSession,
  loadSession,
  type Session,
  saveSession,
  withTokens,
} from "./session.js";
import { singleFlight } from "./tokenFlow.js";

interface AuthContextValue {
  config: RuntimeConfig;
  session: Session | undefined;
  /**
   * トークン取得後に /api/me でロール・氏名を確認してセッションを開始する。
   * expectedRole と一致しない場合（候補者が採点者画面からログイン等）はトークンを失効させて
   * WrongRoleError を投げる（docs/design.md §4.1）。
   */
  signIn: (tokens: AuthTokens, expectedRole: ScreenRole) => Promise<Session>;
  signOut: () => Promise<void>;
  /**
   * リフレッシュトークンでトークンを更新する（docs/design.md §4.2）。同時に呼ばれても 1 回にまとめる。
   * 更新できなければ（ログインから 8 時間を過ぎた・失効した・無効化された）undefined
   */
  refresh: () => Promise<Session | undefined>;
}

export class WrongRoleError extends Error {}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider(props: { config: RuntimeConfig; children: ReactNode }) {
  const { config } = props;
  const [session, setSession] = useState<Session | undefined>(() => loadSession());
  // 非同期の更新から、最新のセッションを読むための参照
  const latest = useRef(session);
  latest.current = session;

  const revoke = useCallback(
    async (refreshToken: string | undefined) => {
      // 失効に失敗してもローカルのセッションは破棄済み（トークンは最長 60 分で失効する）
      if (refreshToken) await revokeToken(config, refreshToken).catch(() => undefined);
    },
    [config],
  );

  const signIn = useCallback(
    async (tokens: AuthTokens, expectedRole: ScreenRole) => {
      let me: Awaited<ReturnType<typeof getMe>>;
      try {
        me = await getMe(tokens.accessToken);
      } catch (e) {
        await revoke(tokens.refreshToken);
        throw e;
      }
      if (!me.roles.includes(expectedRole)) {
        await revoke(tokens.refreshToken);
        throw new WrongRoleError();
      }
      const s = createSession(tokens, me, expectedRole);
      saveSession(s);
      setSession(s);
      return s;
    },
    [revoke],
  );

  const signOut = useCallback(async () => {
    const refreshToken = session?.tokens.refreshToken;
    clearSession();
    setSession(undefined);
    await revoke(refreshToken);
  }, [revoke, session]);

  const [refresh] = useState(() =>
    singleFlight(async (): Promise<Session | undefined> => {
      const current = latest.current;
      const refreshToken = current?.tokens.refreshToken;
      if (!current || !refreshToken || !canRefresh(current)) return undefined;
      try {
        const next = withTokens(current, await refreshTokens(config, refreshToken));
        // 更新している間にログアウト・別の利用者でログインしていたら、使わない
        if (latest.current?.tokens.refreshToken !== refreshToken) return undefined;
        saveSession(next);
        latest.current = next;
        setSession(next);
        return next;
      } catch {
        return undefined;
      }
    }),
  );

  const value = useMemo(
    () => ({ config, session, signIn, signOut, refresh }),
    [config, session, signIn, signOut, refresh],
  );
  return <AuthContext.Provider value={value}>{props.children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("AuthProvider の外で useAuth が呼ばれました");
  return ctx;
}
