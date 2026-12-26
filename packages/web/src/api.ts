import {
  type ApiErrorBody,
  type ApiErrorCode,
  type LoginStartResponse,
  type LoginVerifyRequest,
  type MeResponse,
  REQUEST_HEADER,
} from "@provenix/shared";

/** API 呼び出しのエラー。status / code で分岐する */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode | "NETWORK",
    message: string,
  ) {
    super(message);
  }
}

/**
 * 同一オリジンの /api/* を呼ぶ（CloudFront が API Gateway へ転送する）。
 * ログインのセッションは HttpOnly の Cookie で、ブラウザが付ける（docs/design.md §17.4）。
 * 書き込みの要求（GET・HEAD 以外）には、CSRF の対策の独自のヘッダーを付ける（§17.6）
 */
export async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
  /** 応答の読み方。blob はファイル（CSV など）を受け取るとき（text() と違い BOM を残す） */
  read: "json" | "blob" = "json",
): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      ...init,
      credentials: "same-origin",
      headers: {
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(method !== "GET" && method !== "HEAD" ? { [REQUEST_HEADER]: "1" } : {}),
        ...init.headers,
      },
    });
  } catch {
    throw new ApiError(0, "NETWORK", "通信に失敗しました");
  }
  if (res.status === 204) return undefined as T;
  if (res.ok && read === "blob") return (await res.blob()) as T;
  const body = (await res.json().catch(() => undefined)) as unknown;
  if (!res.ok) {
    const err = (body as Partial<ApiErrorBody> | undefined)?.error;
    const code = err?.code ?? (res.status === 401 ? "UNAUTHORIZED" : "INTERNAL");
    throw new ApiError(res.status, code, err?.message ?? res.statusText);
  }
  return body as T;
}

const post = <T>(path: string, body: unknown) =>
  apiFetch<T>(path, { method: "POST", body: JSON.stringify(body) });

export const getMe = () => apiFetch<MeResponse>("/me");

/** パスコードをメールで送らせる（docs/design.md §17.2） */
export const startLogin = (email: string) => post<LoginStartResponse>("/auth/start", { email });

/** パスコードを確かめてログインする。成功するとセッションの Cookie が付く */
export const verifyLogin = (req: LoginVerifyRequest) => post<MeResponse>("/auth/verify", req);

/** ログアウト（セッションと Cookie を消す） */
export const logout = () => post<void>("/auth/logout", {});

/** 利用者に見せるエラーメッセージ。サーバー内部のエラーは汎用メッセージにする */
export function messageOf(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === "NETWORK") return "通信に失敗しました。接続を確認して再度お試しください。";
    if (e.code === "UNAUTHORIZED" || e.code === "SESSION_EXPIRED")
      return "ログインの有効期限が切れました。再度ログインしてください。";
    if (e.status >= 500) return "エラーが発生しました。時間をおいて再度お試しください。";
    return e.message;
  }
  return "エラーが発生しました。時間をおいて再度お試しください。";
}
