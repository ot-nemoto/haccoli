import { canRefresh, isExpired, needsRefresh, type Session } from "./session.js";

/**
 * 同時に呼ばれても 1 回だけ実行する（実行中なら、その結果を待つ）。
 * 画面の複数の部品が同時に API を呼んでも、トークンの更新を 1 回にまとめるため
 */
export function singleFlight<T>(fn: () => Promise<T>): () => Promise<T> {
  let inflight: Promise<T> | undefined;
  return () => {
    inflight ??= fn().finally(() => {
      inflight = undefined;
    });
    return inflight;
  };
}

/**
 * ログイン中の利用者として呼ぶ（docs/design.md §4.2）。
 * - アクセストークンの期限が近ければ、先にリフレッシュトークンで更新する
 * - 401 なら 1 回だけ更新して呼び直す（期限の判定と、サーバーの時刻のずれに備える）
 * - 更新できず、トークンも使えなければ、ログイン画面へ移る（toLogin）
 */
export async function callWithSession<T>(opts: {
  session: Session | undefined;
  /**
   * 更新したセッション。更新できなければ（拒否された）undefined。通信のエラーは投げる
   * （同時の呼び出しでまとめるのは呼び出し側）
   */
  refresh: () => Promise<Session | undefined>;
  call: (accessToken: string) => Promise<T>;
  toLogin: () => Promise<void>;
  isUnauthorized: (e: unknown) => boolean;
  /** ログインが切れたことを示すエラー（toLogin の後に投げる） */
  expired: () => Error;
  now?: () => number;
}): Promise<T> {
  const now = () => opts.now?.() ?? Date.now();
  const fail = async (): Promise<never> => {
    await opts.toLogin();
    throw opts.expired();
  };
  let session = opts.session;
  if (!session) return fail();
  if (needsRefresh(session, now()) && canRefresh(session, now())) {
    // 更新に失敗しても、まだ使えるトークンならそのまま使う（期限の 5 分前から更新するため）。
    // 通信のエラーで、トークンも切れていれば、そのエラーを投げる（ログアウトはさせない）
    try {
      session = (await opts.refresh()) ?? session;
    } catch (e) {
      if (isExpired(session, now())) throw e;
    }
  }
  if (isExpired(session, now())) return fail();
  try {
    return await opts.call(session.tokens.accessToken);
  } catch (e) {
    if (!opts.isUnauthorized(e)) throw e;
    const refreshed = canRefresh(session, now()) ? await opts.refresh() : undefined;
    if (!refreshed) return fail();
    try {
      return await opts.call(refreshed.tokens.accessToken);
    } catch (e2) {
      if (opts.isUnauthorized(e2)) return fail();
      throw e2;
    }
  }
}
