import type { ApiError } from "../api.js";

/**
 * ログイン画面で知らせる理由（docs/design.md §17.8）。expired：ログインから 8 時間を過ぎた・ログアウト済み
 * （SESSION_EXPIRED）。unavailable：無効化された・ロールが外れた（ACCOUNT_UNAVAILABLE）
 */
export type LoginReason = "expired" | "unavailable";

/** 401 の理由。Cookie が無かった（UNAUTHORIZED）ときは無し */
export function reasonOf(e: ApiError): LoginReason | undefined {
  if (e.code === "ACCOUNT_UNAVAILABLE") return "unavailable";
  if (e.code === "SESSION_EXPIRED") return "expired";
  return undefined;
}

/**
 * ログイン画面に出す知らせ。遷移元が渡した理由（location.state）を優先し、無ければログインの状態が持つ理由を使う。
 * 使っている途中の 401 では、元の画面のガードが理由を付けずにログイン画面へ送ることがあるため、
 * 理由はログインの状態にも持たせる（#106）
 */
export function loginNoticeOf(
  navReason: unknown,
  state: { status: string; reason?: LoginReason },
): LoginReason | undefined {
  if (navReason === "expired" || navReason === "unavailable") return navReason;
  return state.status === "anonymous" ? state.reason : undefined;
}
