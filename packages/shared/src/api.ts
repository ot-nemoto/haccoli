import type { Role } from "./roles.js";

/**
 * API のリクエスト・レスポンス型（docs/design.md §7）。api と web で共有する。
 * 採点者向けの型には候補者の email を含めないこと（§6.1）。
 */

/** GET /api/me。POST /api/auth/verify の応答も同じ形 */
export interface MeResponse {
  sub: string;
  name: string;
  /** ログイン時のグループと登録情報の両方にあるロール（§14.3・§17.5） */
  roles: Role[];
}

/**
 * ログインのセッション ID を入れる Cookie（docs/design.md §17.4）。HttpOnly のため画面からは読めない。
 * `__Host-` を付け、このドメインだけに送る
 */
export const SESSION_COOKIE = "__Host-provenix_session";

/** 書き込みの要求（GET・HEAD 以外）に画面が付けるヘッダー（CSRF の対策。§17.6） */
export const REQUEST_HEADER = "X-Provenix-Request";

/** POST /api/auth/start */
export interface LoginStartRequest {
  email: string;
}
export interface LoginStartResponse {
  /** パスコードの確認に使う値（Cognito の Session。パスコードが無ければ使えない） */
  challenge: string;
}

/** POST /api/auth/verify */
export interface LoginVerifyRequest {
  email: string;
  code: string;
  challenge: string;
  /** ログインした画面のロール。持っていなければ拒否する（§17.2） */
  screen: Role;
}

export type ApiErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  /** 楽観ロックの競合（別の画面・端末で更新された）。再読み込みが必要 */
  | "VERSION_CONFLICT"
  /** 受験の状態（提出済み・期限切れ・未開始など）により操作できない */
  | "INVALID_STATE"
  | "VALIDATION"
  /** 応答が大きすぎて返せない（Lambda の応答の上限）。CLI で行う */
  | "TOO_LARGE"
  /**
   * Cookie のセッションが無い・期限（ログインから 8 時間）を過ぎた・ログアウト済み。Cookie は消した（§17.5）。
   * 画面は未ログインとして扱い、「ログインの有効期限が切れました」と出す（Cookie が無いときは UNAUTHORIZED）
   */
  | "SESSION_EXPIRED"
  /**
   * 利用者が無効化された・ロールがすべて外れた。セッションと Cookie は消した（§17.5）。
   * 画面は未ログインとして扱い、「このアカウントは使えません」と出す
   */
  | "ACCOUNT_UNAVAILABLE"
  /** パスコードが正しくない。同じパスコードの入力からやり直せる（§17.2） */
  | "LOGIN_RETRY"
  /** パスコードの期限が切れた・試行の上限など。メールアドレスの入力からやり直す */
  | "LOGIN_RESTART"
  /** 試行が多すぎる。しばらく待ってからやり直す */
  | "TOO_MANY_REQUESTS"
  | "INTERNAL";

/** エラー時のレスポンス本文 */
export interface ApiErrorBody {
  error: { code: ApiErrorCode; message: string };
}
