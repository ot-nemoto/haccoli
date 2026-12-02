import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { dynamoSessionStore, hashSessionId, SESSION_MAX_MS, sessionKey } from "./sessions.js";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "ap-northeast-1" }));
const ddbMock = mockClient(ddb);
const NOW = new Date("2026-12-02T00:00:00.000Z");

describe("ログインのセッション（docs/design.md §17.3）", () => {
  let now: Date;
  const store = dynamoSessionStore({ ddb, tableName: "t", now: () => now });

  beforeEach(() => {
    ddbMock.reset();
    now = NOW;
  });

  it("ID は 32 バイトの乱数で、テーブルには ID の SHA-256 だけを、8 時間の期限・TTL と保存する", async () => {
    ddbMock.on(PutCommand).resolves({});
    const { id, session } = await store.create({ sub: "s1", groups: ["grader", "admin"] });
    expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const input = ddbMock.commandCalls(PutCommand)[0]?.args[0].input;
    expect(input?.Item).toEqual({
      PK: `SESSION#${hashSessionId(id)}`,
      SK: "SESSION",
      type: "Session",
      sub: "s1",
      groups: ["grader", "admin"],
      loginAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + SESSION_MAX_MS).toISOString(),
      ttl: (NOW.getTime() + SESSION_MAX_MS) / 1000,
    });
    // テーブルに ID そのものを残さない
    expect(JSON.stringify(input)).not.toContain(id);
    expect(input?.ConditionExpression).toBe("attribute_not_exists(PK)");
    expect(session.expiresAt).toBe("2026-12-02T08:00:00.000Z");
    // 管理者 API の Scan は type（User・Attempt・Exam・ExamDraft）で絞るため、セッションは混ざらない
    expect(input?.Item?.type).not.toMatch(/^(User|Attempt|Exam|ExamDraft)$/);
  });

  it("作るたびに別の ID になる", async () => {
    ddbMock.on(PutCommand).resolves({});
    const a = await store.create({ sub: "s1", groups: [] });
    const b = await store.create({ sub: "s1", groups: [] });
    expect(a.id).not.toBe(b.id);
  });

  it("読むときは ID のハッシュで強い整合性で読み、期限を過ぎていれば使わない", async () => {
    const id = "a".repeat(43);
    ddbMock.on(GetCommand).resolves({
      Item: {
        ...sessionKey(id),
        sub: "s1",
        groups: ["candidate"],
        loginAt: NOW.toISOString(),
        expiresAt: "2026-12-02T08:00:00.000Z",
      },
    });
    expect(await store.get(id)).toEqual({
      sub: "s1",
      groups: ["candidate"],
      loginAt: NOW.toISOString(),
      expiresAt: "2026-12-02T08:00:00.000Z",
    });
    expect(ddbMock.commandCalls(GetCommand)[0]?.args[0].input).toMatchObject({
      Key: { PK: `SESSION#${hashSessionId(id)}`, SK: "SESSION" },
      ConsistentRead: true,
    });
    now = new Date("2026-12-02T07:59:59.999Z");
    expect(await store.get(id)).toBeDefined();
    // TTL で消えるのは遅れることがあるため、期限そのもので判断する
    now = new Date("2026-12-02T08:00:00.000Z");
    expect(await store.get(id)).toBeUndefined();
  });

  it("無い・形の違う ID は使わない（形の違う ID はテーブルを読まない）", async () => {
    ddbMock.on(GetCommand).resolves({});
    expect(await store.get("b".repeat(43))).toBeUndefined();
    expect(await store.get("short")).toBeUndefined();
    expect(await store.get(`${"c".repeat(42)}=`)).toBeUndefined();
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(1);
  });

  it("消すときも ID のハッシュで消す", async () => {
    ddbMock.on(DeleteCommand).resolves({});
    const id = "d".repeat(43);
    await store.delete(id);
    await store.delete("bad id");
    expect(ddbMock.commandCalls(DeleteCommand).map((c) => c.args[0].input.Key)).toEqual([
      sessionKey(id),
    ]);
  });
});
