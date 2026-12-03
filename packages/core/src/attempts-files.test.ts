import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AttemptRecord,
  cancelAttempt,
  createUploadUrl,
  expireAttempts,
  extendAttempt,
  saveAnswer,
} from "./attempts.js";
import { NotFoundError, StateError, ValidationError } from "./errors.js";
import { parseExamDefinition } from "./exams.js";
import type { FileStore } from "./files.js";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "ap-northeast-1" }));
const ddbMock = mockClient(ddb);
const NOW = "2026-11-21T03:00:00.000Z";

const files = {
  createUploadPost: vi.fn(async (key: string, maxBytes: number) => ({
    url: "https://bucket.s3.amazonaws.com/",
    fields: { key, max: String(maxBytes) },
  })),
  inspect: vi.fn(async () => ({
    size: 10,
    head: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    sha256: "f".repeat(64),
  })),
  delete: vi.fn(async () => undefined),
  createDownloadUrl: vi.fn(async () => "https://example.com/dl"),
} satisfies FileStore;
const deps = {
  ddb,
  tableName: "t",
  auditTableName: "audit",
  actor: { type: "iam" as const, arn: "arn:aws:iam::123456789012:user/test" },
  now: () => new Date(NOW),
  files,
};

const exam = parseExamDefinition({
  examId: "ex",
  title: "課題",
  intro: "",
  sections: [
    {
      title: "セクション",
      questions: [
        { qid: "q1", type: "text", body: "b" },
        { qid: "q3", type: "file", body: "b", file: { maxSizeMB: 5 } },
      ],
    },
  ],
});
const attempt: AttemptRecord = {
  attemptId: "at1",
  candidateSub: "me",
  candidateName: "山田",
  examId: "ex",
  examVersion: 902,
  examTitle: "課題",
  status: "IN_PROGRESS",
  issuedAt: "2026-11-01T00:00:00.000Z",
  deadlineAt: "2026-11-30T14:59:59.999Z",
  startedAt: "2026-11-02T00:00:00.000Z",
};

function withAttempt(a: Partial<AttemptRecord> = {}, answerItem?: Record<string, unknown>) {
  ddbMock
    .on(GetCommand, { Key: { PK: "ATTEMPT#at1", SK: "META" } })
    .resolves({ Item: { ...attempt, ...a } })
    .on(GetCommand, { Key: { PK: "EXAM#ex", SK: "V#000902" } })
    .resolves({ Item: { definition: exam } })
    .on(GetCommand, { Key: { PK: "ATTEMPT#at1", SK: "ANS#q3" } })
    .resolves({ Item: answerItem });
}

const txCanceled = (codes: string[]) =>
  Object.assign(new Error("canceled"), {
    name: "TransactionCanceledException",
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

/** 業務テーブルの更新と監査ログ（同じトランザクション） */
const txItems = () => ddbMock.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems;

beforeEach(() => {
  ddbMock.reset();
  vi.clearAllMocks();
});

describe("createUploadUrl", () => {
  const req = (over: Partial<Parameters<typeof createUploadUrl>[1]> = {}) =>
    createUploadUrl(deps, {
      attemptId: "at1",
      candidateSub: "me",
      qid: "q3",
      fileName: "src.zip",
      size: 1000,
      ...over,
    });

  it("問題の上限サイズで署名付き POST を発行する", async () => {
    withAttempt();
    const res = await req();
    expect(res.fileKey).toMatch(/^attempts\/at1\/q3\/[0-9a-f-]{36}\/src\.zip$/);
    expect(res.maxBytes).toBe(5 * 1024 * 1024);
    expect(files.createUploadPost).toHaveBeenCalledWith(res.fileKey, 5 * 1024 * 1024);
  });

  it("サイズが上限ちょうどなら発行する", async () => {
    withAttempt();
    await expect(req({ size: 5 * 1024 * 1024 })).resolves.toMatchObject({
      maxBytes: 5 * 1024 * 1024,
    });
  });

  it.each([
    ["ファイル提出でない問題", { qid: "q1" }],
    ["zip 以外", { fileName: "src.7z" }],
    ["上限超過", { size: 5 * 1024 * 1024 + 1 }],
  ])("%s は ValidationError", async (_, over) => {
    withAttempt();
    await expect(req(over)).rejects.toBeInstanceOf(ValidationError);
    expect(files.createUploadPost).not.toHaveBeenCalled();
  });

  it("期限後・提出後は発行しない", async () => {
    withAttempt({ deadlineAt: "2026-11-20T14:59:59.999Z" });
    await expect(req()).rejects.toMatchObject({ reason: "EXPIRED" });
    withAttempt({ status: "SUBMITTED" });
    await expect(req()).rejects.toMatchObject({ reason: "ALREADY_SUBMITTED" });
    expect(files.createUploadPost).not.toHaveBeenCalled();
  });

  it("他人の受験は NotFound", async () => {
    withAttempt({ candidateSub: "other" });
    await expect(req()).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("saveAnswer（ファイル）", () => {
  const save = (fileKey = "attempts/at1/q3/new/src.zip", version = 0) =>
    saveAnswer(deps, {
      attemptId: "at1",
      candidateSub: "me",
      qid: "q3",
      content: { fileKey, fileName: "src.zip" },
      version,
    });

  it("S3 の実体を検証し、サイズ・SHA-256 を記録する", async () => {
    withAttempt();
    ddbMock.on(TransactWriteCommand).resolves({});
    await save();
    expect(files.inspect).toHaveBeenCalledWith("attempts/at1/q3/new/src.zip", 5 * 1024 * 1024);
    const put = ddbMock.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems?.[1];
    expect(put?.Put?.Item?.content).toEqual({
      fileKey: "attempts/at1/q3/new/src.zip",
      fileName: "src.zip",
      size: 10,
      sha256: "f".repeat(64),
      uploadedAt: NOW,
    });
    expect(files.delete).not.toHaveBeenCalled();
  });

  it("差し替えたら前のファイルを削除する", async () => {
    withAttempt({}, { content: { fileKey: "attempts/at1/q3/old/src.zip" } });
    ddbMock.on(TransactWriteCommand).resolves({});
    await save("attempts/at1/q3/new/src.zip", 1);
    expect(files.delete).toHaveBeenCalledWith("attempts/at1/q3/old/src.zip");
  });

  it("保存に失敗したら前のファイルは消さない", async () => {
    withAttempt({}, { content: { fileKey: "attempts/at1/q3/old/src.zip" } });
    ddbMock.on(TransactWriteCommand).rejects(
      Object.assign(new Error("x"), {
        name: "TransactionCanceledException",
        CancellationReasons: [{ Code: "None" }, { Code: "ConditionalCheckFailed" }],
      }),
    );
    await expect(save("attempts/at1/q3/new/src.zip", 1)).rejects.toThrow("他の画面");
    expect(files.delete).not.toHaveBeenCalled();
  });

  it("提出後はファイルを読む前に拒否する", async () => {
    withAttempt({ status: "SUBMITTED" });
    await expect(save()).rejects.toBeInstanceOf(StateError);
    expect(files.inspect).not.toHaveBeenCalled();
  });
});

describe("expireAttempts", () => {
  it("期限切れの未着手・回答中を条件付きで EXPIRED にし、競合したものは飛ばす", async () => {
    ddbMock
      .on(UpdateCommand)
      .resolves({})
      .on(UpdateCommand, { Key: { PK: "ATTEMPT#a3", SK: "META" } })
      .rejects(Object.assign(new Error("x"), { name: "ConditionalCheckFailedException" }))
      .on(QueryCommand, { ExpressionAttributeValues: { ":pk": "STATUS#NOT_STARTED", ":now": NOW } })
      .resolves({ Items: [{ attemptId: "a1" }] })
      .on(QueryCommand, { ExpressionAttributeValues: { ":pk": "STATUS#IN_PROGRESS", ":now": NOW } })
      .resolves({ Items: [{ attemptId: "a2" }, { attemptId: "a3" }] });
    await expect(expireAttempts(deps)).resolves.toEqual({ expired: ["a1", "a2"] });
    // 競合（条件の失敗）は試し直さない
    expect(
      ddbMock.commandCalls(UpdateCommand, { Key: { PK: "ATTEMPT#a3", SK: "META" } }),
    ).toHaveLength(1);
    const queries = ddbMock.commandCalls(QueryCommand).map((c) => c.args[0].input);
    expect(queries.every((q) => q.IndexName === "GSI2")).toBe(true);
    const update = ddbMock.commandCalls(UpdateCommand)[0]?.args[0].input;
    expect(update?.ConditionExpression).toBe("#s = :cur AND deadlineAt <= :now");
    expect(update?.ExpressionAttributeValues).toMatchObject({
      ":next": "EXPIRED",
      ":cur": "NOT_STARTED",
      ":gsi2pk": "STATUS#EXPIRED",
    });
  });

  it("保存のトランザクションと重なったら、試し直して EXPIRED にする（#110）", async () => {
    ddbMock
      .on(UpdateCommand)
      .rejectsOnce(Object.assign(new Error("x"), { name: "TransactionConflictException" }))
      .resolves({})
      .on(QueryCommand, { ExpressionAttributeValues: { ":pk": "STATUS#NOT_STARTED", ":now": NOW } })
      .resolves({ Items: [] })
      .on(QueryCommand, { ExpressionAttributeValues: { ":pk": "STATUS#IN_PROGRESS", ":now": NOW } })
      .resolves({ Items: [{ attemptId: "a1" }] });
    await expect(expireAttempts(deps)).resolves.toEqual({ expired: ["a1"] });
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(2);
  });

  it("試し直しても衝突が続いた受験は飛ばし、ほかの受験の期限処理を続ける（#110）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    ddbMock
      .on(UpdateCommand)
      .resolves({})
      .on(UpdateCommand, { Key: { PK: "ATTEMPT#a1", SK: "META" } })
      .rejects(Object.assign(new Error("x"), { name: "TransactionConflictException" }))
      .on(QueryCommand, { ExpressionAttributeValues: { ":pk": "STATUS#NOT_STARTED", ":now": NOW } })
      .resolves({ Items: [] })
      .on(QueryCommand, { ExpressionAttributeValues: { ":pk": "STATUS#IN_PROGRESS", ":now": NOW } })
      .resolves({ Items: [{ attemptId: "a1" }, { attemptId: "a2" }] });
    await expect(expireAttempts(deps)).resolves.toEqual({ expired: ["a2"] });
    expect(
      ddbMock.commandCalls(UpdateCommand, { Key: { PK: "ATTEMPT#a1", SK: "META" } }),
    ).toHaveLength(5);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"attemptId":"a1"'));
    warn.mockRestore();
  });
});

describe("extendAttempt", () => {
  const extend = (deadline = "2026-12-15") => extendAttempt(deps, { attemptId: "at1", deadline });

  it.each([
    ["開始済みの EXPIRED → IN_PROGRESS", { status: "EXPIRED" as const }, "IN_PROGRESS"],
    [
      "未着手の EXPIRED → NOT_STARTED",
      { status: "EXPIRED" as const, startedAt: undefined },
      "NOT_STARTED",
    ],
    ["回答中はそのまま", {}, "IN_PROGRESS"],
  ])("%s", async (_, a, next) => {
    withAttempt(a);
    ddbMock.on(TransactWriteCommand).resolves({});
    const res = await extend();
    expect(res.after).toMatchObject({ status: next, deadlineAt: "2026-12-15T14:59:59.999Z" });
    const input = txItems()?.[0]?.Update;
    expect(input?.ExpressionAttributeValues).toMatchObject({
      ":next": next,
      ":cur": (a as Partial<AttemptRecord>).status ?? "IN_PROGRESS",
      ":deadline": "2026-12-15T14:59:59.999Z",
      ":gsi2pk": `STATUS#${next}`,
    });
    expect(input?.UpdateExpression).toContain("GSI2SK = :deadline");
    expect(input?.UpdateExpression).toContain("REMOVE expiredAt");
    expect(txItems()?.[1]?.Put?.Item).toMatchObject({
      action: "attempt.extend",
      target: { type: "attempt", id: "at1" },
      detail: { deadlineAfter: "2026-12-15T14:59:59.999Z", statusAfter: next },
    });
  });

  it("提出済みは変更できない", async () => {
    withAttempt({ status: "SUBMITTED" });
    await expect(extend()).rejects.toBeInstanceOf(StateError);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("保存のトランザクションと重なったら、試し直して変更する（#110）", async () => {
    withAttempt();
    ddbMock
      .on(TransactWriteCommand)
      .rejectsOnce(txCanceled(["TransactionConflict", "None"]))
      .resolves({});
    await expect(extend()).resolves.toMatchObject({ after: { status: "IN_PROGRESS" } });
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(2);
  });

  it("過去日は指定できない", async () => {
    await expect(extend("2026-11-01")).rejects.toThrow("過去");
  });
});

describe("cancelAttempt", () => {
  const cancel = () => cancelAttempt(deps, { attemptId: "at1" });

  it.each([
    ["受験中", {}],
    ["未着手", { status: "NOT_STARTED" as const, startedAt: undefined }],
  ])("%s の受験を取り消す（読み込み時の状態を条件にする）", async (_, a) => {
    withAttempt(a);
    ddbMock.on(TransactWriteCommand).resolves({});
    const res = await cancel();
    expect(res.after).toMatchObject({ status: "CANCELED", canceledAt: NOW });
    const input = txItems()?.[0]?.Update;
    expect(input?.ConditionExpression).toBe("#s = :cur AND deadlineAt > :now");
    expect(input?.ExpressionAttributeValues).toEqual({
      ":canceled": "CANCELED",
      ":cur": (a as Partial<AttemptRecord>).status ?? "IN_PROGRESS",
      ":now": NOW,
      ":gsi2pk": "STATUS#CANCELED",
    });
    expect(txItems()?.[1]?.Put?.Item).toMatchObject({
      action: "attempt.cancel",
      target: { type: "attempt", id: "at1" },
    });
  });

  it.each([
    ["提出済み", { status: "SUBMITTED" as const }],
    ["採点中", { status: "GRADING" as const }],
    ["期限切れ", { status: "EXPIRED" as const }],
    ["期限が過ぎた受験中（バッチ処理前）", { deadlineAt: "2026-11-20T14:59:59.999Z" }],
    ["取消済み", { status: "CANCELED" as const }],
  ])("%s は取り消せない", async (_, a) => {
    withAttempt(a);
    await expect(cancel()).rejects.toBeInstanceOf(StateError);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("読み込み後に提出された・期限を迎えた場合は StateError", async () => {
    withAttempt();
    ddbMock.on(TransactWriteCommand).rejects(txCanceled(["ConditionalCheckFailed", "None"]));
    await expect(cancel()).rejects.toThrow("状態が変わりました");
  });

  it("保存のトランザクションと重なったら、書き込む直前の時刻で試し直して取り消す（#110）", async () => {
    withAttempt();
    let clock = Date.parse(NOW);
    const later = new Date(clock + 1_000).toISOString();
    ddbMock
      .on(TransactWriteCommand)
      .callsFakeOnce(() => {
        clock += 1_000;
        throw txCanceled(["TransactionConflict", "None"]);
      })
      .resolves({});
    const res = await cancelAttempt({ ...deps, now: () => new Date(clock) }, { attemptId: "at1" });
    expect(res.after).toMatchObject({ status: "CANCELED", canceledAt: later });
    const calls = ddbMock.commandCalls(TransactWriteCommand);
    expect(calls).toHaveLength(2);
    expect(
      calls[1]?.args[0].input.TransactItems?.[0]?.Update?.ExpressionAttributeValues,
    ).toMatchObject({ ":now": later });
  });

  it("条件の失敗は試し直さない", async () => {
    withAttempt();
    ddbMock.on(TransactWriteCommand).rejects(txCanceled(["ConditionalCheckFailed", "None"]));
    await expect(cancel()).rejects.toBeInstanceOf(StateError);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  it("存在しない受験は NotFound", async () => {
    ddbMock.on(GetCommand).resolves({});
    await expect(cancel()).rejects.toBeInstanceOf(NotFoundError);
  });
});
