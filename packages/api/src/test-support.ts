import type { LoginSession, Role, SessionStore } from "@provenix/core";
import { REQUEST_HEADER, SESSION_COOKIE } from "@provenix/shared";
import { ORIGIN_HEADER } from "./auth.js";
import type { LoginService } from "./login.js";

/**
 * API のテスト用の部品（テストからだけ読み込む。Lambda のバンドルには入らない）。
 * セッションはメモリに置き、Cookie・CloudFront の秘密のヘッダー・CSRF のヘッダーを付けて呼ぶ
 */
export const TEST_ORIGIN_SECRET = "test-origin-secret";

export interface FakeSessions extends SessionStore {
  /** セッションを置き、その ID を返す */
  add(sub: string, groups: Role[] | string): string;
  readonly deleted: string[];
  readonly created: { id: string; sub: string; groups: Role[] }[];
}

/** groups は配列か、"[grader admin]" の形（これまでのテストのクレームの書き方） */
function groupsOf(groups: Role[] | string): Role[] {
  if (Array.isArray(groups)) return groups;
  return groups
    .replace(/^\[|\]$/g, "")
    .split(/[\s,]+/)
    .filter(Boolean) as Role[];
}

export function fakeSessions(): FakeSessions {
  const items = new Map<string, LoginSession>();
  const deleted: string[] = [];
  const created: { id: string; sub: string; groups: Role[] }[] = [];
  let seq = 0;
  const put = (sub: string, groups: Role[]) => {
    const id = `sid-${++seq}`;
    items.set(id, {
      sub,
      groups,
      loginAt: "2026-12-02T00:00:00.000Z",
      expiresAt: "2026-12-02T08:00:00.000Z",
    });
    return id;
  };
  return {
    deleted,
    created,
    add: (sub, groups) => put(sub, groupsOf(groups)),
    async create(input) {
      const id = put(input.sub, [...input.groups]);
      created.push({ id, sub: input.sub, groups: [...input.groups] });
      return { id, session: items.get(id) as LoginSession };
    },
    async get(id) {
      return items.get(id);
    },
    async delete(id) {
      deleted.push(id);
      items.delete(id);
    },
  };
}

export function fakeLogin(overrides: Partial<LoginService> = {}): LoginService {
  return {
    start: async () => ({ challenge: "challenge" }),
    verify: async () => {
      throw new Error("verify は未設定です");
    },
    ...overrides,
  };
}

/** 要求のヘッダー（CloudFront の秘密のヘッダー、セッションの Cookie、書き込みなら CSRF のヘッダー） */
export function requestHeaders(
  sessionId: string | undefined,
  method = "GET",
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    [ORIGIN_HEADER]: TEST_ORIGIN_SECRET,
    ...(sessionId ? { Cookie: `${SESSION_COOKIE}=${sessionId}` } : {}),
    ...(method !== "GET" && method !== "HEAD" ? { [REQUEST_HEADER]: "1" } : {}),
    ...extra,
  };
}

/** init（method・headers・body）に、要求のヘッダーを足す */
export function withSession(sessionId: string | undefined, init: RequestInit = {}): RequestInit {
  const method = init.method ?? "GET";
  return {
    ...init,
    headers: requestHeaders(sessionId, method, (init.headers ?? {}) as Record<string, string>),
  };
}
