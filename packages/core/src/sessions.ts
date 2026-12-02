import { createHash, randomBytes } from "node:crypto";
import {
  DeleteCommand,
  type DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import type { Role } from "./roles.js";

/**
 * ログインのセッション（docs/design.md §17.3）。画面には Cookie でセッション ID だけを渡し、
 * テーブルには ID の SHA-256 だけを保存する（テーブルを読まれても Cookie を作れない）
 */
export interface LoginSession {
  sub: string;
  /** ログイン時の ID トークンの cognito:groups（§14.3 の「グループ」） */
  groups: Role[];
  /** ログインした時刻（ISO 8601） */
  loginAt: string;
  /** これを過ぎたら使わない（ログインから 8 時間。ISO 8601） */
  expiresAt: string;
}

/** ログインから再ログイン（パスコードの入力）までの上限（§17.1） */
export const SESSION_MAX_MS = 8 * 60 * 60 * 1000;

export interface SessionStore {
  /** セッションを作り、Cookie に入れる ID を返す */
  create(input: { sub: string; groups: Role[] }): Promise<{ id: string; session: LoginSession }>;
  /** 使えるセッション。無い・期限を過ぎていれば undefined */
  get(id: string): Promise<LoginSession | undefined>;
  /** セッションを消す。無くても成功する */
  delete(id: string): Promise<void>;
}

export interface SessionDeps {
  ddb: DynamoDBDocumentClient;
  tableName: string;
  now?: () => Date;
}

/** セッション ID のハッシュ（テーブルのキーに使う） */
export function hashSessionId(id: string): string {
  return createHash("sha256").update(id).digest("base64url");
}

export const sessionKey = (id: string) => ({ PK: `SESSION#${hashSessionId(id)}`, SK: "SESSION" });

/** セッション ID は 32 バイトの乱数（base64url） */
export function newSessionId(): string {
  return randomBytes(32).toString("base64url");
}

/** Cookie の値として受け付ける形（base64url の 43 文字）。それ以外はテーブルを読まずに拒否する */
const SESSION_ID = /^[A-Za-z0-9_-]{43}$/;

export function dynamoSessionStore(deps: SessionDeps): SessionStore {
  const nowOf = () => deps.now?.() ?? new Date();
  return {
    async create(input) {
      const id = newSessionId();
      const now = nowOf();
      const expires = new Date(now.getTime() + SESSION_MAX_MS);
      const session: LoginSession = {
        sub: input.sub,
        groups: [...input.groups],
        loginAt: now.toISOString(),
        expiresAt: expires.toISOString(),
      };
      await deps.ddb.send(
        new PutCommand({
          TableName: deps.tableName,
          Item: {
            ...sessionKey(id),
            // 管理者 API の Scan は type で絞るため、セッションは一覧に混ざらない（§17.3）
            type: "Session",
            ...session,
            // DynamoDB の TTL で消す（エポック秒。消えるのは遅れることがあるため、読むときにも期限を確かめる）
            ttl: Math.ceil(expires.getTime() / 1000),
          },
          // 乱数が重なることは無いが、念のため上書きしない
          ConditionExpression: "attribute_not_exists(PK)",
        }),
      );
      return { id, session };
    },

    async get(id) {
      if (!SESSION_ID.test(id)) return undefined;
      const res = await deps.ddb.send(
        new GetCommand({ TableName: deps.tableName, Key: sessionKey(id), ConsistentRead: true }),
      );
      const item = res.Item;
      if (!item || typeof item.sub !== "string" || typeof item.expiresAt !== "string") {
        return undefined;
      }
      if (nowOf().getTime() >= Date.parse(item.expiresAt)) return undefined;
      return {
        sub: item.sub,
        groups: Array.isArray(item.groups) ? (item.groups as Role[]) : [],
        loginAt: String(item.loginAt),
        expiresAt: item.expiresAt,
      };
    },

    async delete(id) {
      if (!SESSION_ID.test(id)) return;
      await deps.ddb.send(new DeleteCommand({ TableName: deps.tableName, Key: sessionKey(id) }));
    },
  };
}
