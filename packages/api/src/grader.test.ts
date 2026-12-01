import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from "aws-lambda";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "ap-northeast-1" }));
const ddbMock = mockClient(ddb);
const NOW = "2026-11-22T03:00:00.000Z";
const files = {
  createUploadPost: vi.fn(),
  inspect: vi.fn(),
  delete: vi.fn(),
  createDownloadUrl: vi.fn(async () => "https://bucket.s3.amazonaws.com/signed"),
};
const app = createApp({ ddb, tableName: "t", now: () => new Date(NOW), files });

const exam = {
  examId: "ex",
  title: "課題",
  intro: "説明",
  questions: [
    {
      qid: "q1",
      type: "text",
      body: "問1",
      maxLength: 100,
      evaluation: { scale: 5, comment: true },
    },
    {
      qid: "q2",
      type: "text",
      body: "問2",
      maxLength: 100,
      evaluation: { scale: 3, comment: false },
    },
  ],
};
const attempt = {
  SK: "META",
  attemptId: "at1",
  candidateSub: "cand",
  candidateName: "山田",
  examId: "ex",
  examVersion: 701,
  examTitle: "課題",
  status: "SUBMITTED",
  // 採点者には返さない値（応答に紛れ込まないことを確かめるため、あえて持たせる）
  candidateEmail: "cand@example.com",
  issuedAt: "2026-11-01T00:00:00.000Z",
  deadlineAt: "2026-11-30T14:59:59.999Z",
  startedAt: "2026-11-02T00:00:00.000Z",
  submittedAt: "2026-11-03T00:00:00.000Z",
};

function setup(children: Record<string, unknown>[]) {
  ddbMock
    .on(GetCommand, { Key: { PK: "USER#g1", SK: "PROFILE" } })
    .resolves({ Item: { sub: "g1", name: "採点", role: "grader", disabled: false } })
    .on(GetCommand, { Key: { PK: "EXAM#ex", SK: "V#000701" } })
    .resolves({ Item: { definition: exam } })
    .on(QueryCommand, { KeyConditionExpression: "PK = :pk" })
    .resolves({ Items: [attempt, ...children] });
}

const assigned = {
  SK: "ASSIGN#g1",
  graderSub: "g1",
  graderName: "採点",
  assignedAt: NOW,
  status: "ASSIGNED",
};
const event = {
  requestContext: {
    authorizer: {
      jwt: { claims: { sub: "g1", token_use: "access", "cognito:groups": "[grader]" } },
    },
  },
} as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
const call = (path: string, init: RequestInit = {}) =>
  app.request(`/api/grader${path}`, init, { event });
const send = (method: string, path: string, body: unknown) =>
  call(path, {
    method,
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });

beforeEach(() => {
  ddbMock.reset();
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("GET /attempts/:id", () => {
  it("課題（評価の設定を含む）・回答・自分の採点を返し、候補者の email・sub は含めない", async () => {
    setup([
      assigned,
      { SK: "ANS#q1", qid: "q1", content: { text: "回答" }, version: 1, updatedAt: NOW },
    ]);
    const res = await call("/attempts/at1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      candidateName: "山田",
      assignmentStatus: "ASSIGNED",
      answers: { q1: { content: { text: "回答" } } },
      grade: { items: {}, overallComment: "", version: 0 },
    });
    // セクションの無い古い版は、見出し「問題」のセクション 1 つにまとめて返す（docs/design.md §16.5）
    expect(body.sections).toMatchObject([
      {
        title: "問題",
        questions: [
          { qid: "q1", evaluation: { scale: 5, comment: true } },
          { qid: "q2", evaluation: { scale: 3, comment: false } },
        ],
      },
    ]);
    expect(body).not.toHaveProperty("questions");
    expect(body).not.toHaveProperty("candidateSub");
    expect(JSON.stringify(body)).not.toContain('"cand"');
    expect(JSON.stringify(body)).not.toContain("cand@example.com");
  });

  /** ほかの採点者（g2 は確定済み、g3 は下書き） */
  const others = [
    { SK: "ASSIGN#g2", graderSub: "g2", graderName: "確定 太郎", assignedAt: NOW, status: "DONE" },
    {
      SK: "ASSIGN#g3",
      graderSub: "g3",
      graderName: "下書き 花子",
      assignedAt: NOW,
      status: "DRAFT",
    },
    {
      SK: "GRADE#g2",
      graderSub: "g2",
      items: { q1: { level: 5, comment: "確定のコメント" }, q2: { level: 2 } },
      overallComment: "確定の総評",
      version: 2,
      updatedAt: NOW,
      finalizedAt: NOW,
    },
    {
      SK: "GRADE#g3",
      graderSub: "g3",
      items: { q1: { level: 1, comment: "下書きのコメント" } },
      overallComment: "下書きの総評",
      version: 1,
      updatedAt: NOW,
    },
  ];

  it("割り当てがなくても見られる。ほかの採点者は確定した評価だけを返し、下書きは状態だけ（docs/design.md §15.4）", async () => {
    setup([{ ...attempt, status: "GRADING" }, ...others]);
    const res = await call("/attempts/at1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("assignmentStatus");
    expect(body.grade).toEqual({ items: {}, overallComment: "", version: 0 });
    expect(body.others).toEqual([
      {
        graderName: "確定 太郎",
        status: "DONE",
        grade: {
          items: { q1: { level: 5, comment: "確定のコメント" }, q2: { level: 2 } },
          overallComment: "確定の総評",
          finalizedAt: NOW,
        },
      },
      { graderName: "下書き 花子", status: "DRAFT" },
    ]);
    const text = JSON.stringify(body);
    expect(text).not.toContain("下書きのコメント");
    expect(text).not.toContain("下書きの総評");
    // 採点者の sub・候補者の sub は返さない
    expect(text).not.toContain('"g2"');
    expect(text).not.toContain('"cand"');
  });

  it("割り当てられた採点者も、自分の評価の状態を問わず、ほかの採点者の確定した評価を見られる", async () => {
    setup([assigned, ...others]);
    const body = (await (await call("/attempts/at1")).json()) as Record<string, unknown>;
    expect(body.assignmentStatus).toBe("ASSIGNED");
    expect(JSON.stringify(body.others)).toContain("確定のコメント");
  });

  it.each([
    ["提出前", "IN_PROGRESS"],
    ["取消", "CANCELED"],
    ["期限切れ", "EXPIRED"],
  ])("%sの受験は、割り当てがあっても 404", async (_, status) => {
    ddbMock
      .on(GetCommand, { Key: { PK: "USER#g1", SK: "PROFILE" } })
      .resolves({ Item: { sub: "g1", name: "採点", role: "grader", disabled: false } })
      .on(QueryCommand, { KeyConditionExpression: "PK = :pk" })
      .resolves({ Items: [{ ...attempt, status }, assigned] });
    expect((await call("/attempts/at1")).status).toBe(404);
  });
});

describe("GET /attempts（すべての提出）", () => {
  const meta = (id: string, status: string) => ({
    ...attempt,
    PK: `ATTEMPT#${id}`,
    attemptId: id,
    status,
    GSI2PK: `STATUS#${status}`,
    GSI2SK: attempt.deadlineAt,
    assignmentCount: 1,
  });
  function setupList() {
    ddbMock
      .on(GetCommand, { Key: { PK: "USER#g1", SK: "PROFILE" } })
      .resolves({ Item: { sub: "g1", name: "採点", role: "grader", disabled: false } })
      .on(QueryCommand, { IndexName: "GSI2" })
      .callsFake((i) => {
        const pk = String(i.ExpressionAttributeValues[":pk"]);
        if (pk === "STATUS#SUBMITTED") return { Items: [meta("a1", "SUBMITTED")] };
        if (pk === "STATUS#GRADED") return { Items: [meta("a2", "GRADED")] };
        return { Items: [] };
      })
      .on(GetCommand, { Key: { PK: "ATTEMPT#a1", SK: "ASSIGN#g1" } })
      .resolves({})
      .on(GetCommand, { Key: { PK: "ATTEMPT#a2", SK: "ASSIGN#g1" } })
      .resolves({
        Item: {
          graderSub: "g1",
          attemptId: "a2",
          status: "DONE",
          assignedAt: NOW,
          graderName: "採点",
        },
      });
  }

  it("提出済み・採点中・採点完了の受験を、自分の割り当ての状態を添えて返す。候補者の email・sub は返さない", async () => {
    setupList();
    const res = await call("/attempts");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      items: [
        {
          attemptId: "a1",
          examTitle: "課題",
          candidateName: "山田",
          status: "SUBMITTED",
          submittedAt: attempt.submittedAt,
        },
        {
          attemptId: "a2",
          examTitle: "課題",
          candidateName: "山田",
          status: "GRADED",
          submittedAt: attempt.submittedAt,
          assignmentStatus: "DONE",
        },
      ],
    });
    const pks = ddbMock
      .commandCalls(QueryCommand)
      .map((c) => c.args[0].input)
      .filter((i) => i.IndexName === "GSI2")
      .map((i) => i.ExpressionAttributeValues?.[":pk"]);
    expect(pks).toEqual(["STATUS#SUBMITTED", "STATUS#GRADING", "STATUS#GRADED"]);
  });

  it("状態で絞り込める。提出前などの状態は 400", async () => {
    setupList();
    const res = await call("/attempts?status=GRADED");
    expect(((await res.json()) as { items: unknown[] }).items).toHaveLength(1);
    for (const status of ["IN_PROGRESS", "NOT_STARTED", "EXPIRED", "CANCELED", "x"]) {
      expect((await call(`/attempts?status=${status}`)).status).toBe(400);
    }
  });
});

describe("PUT /attempts/:id/grade", () => {
  it("下書きを保存する", async () => {
    setup([assigned]);
    ddbMock.on(TransactWriteCommand).resolves({});
    const res = await send("PUT", "/attempts/at1/grade", {
      items: { q1: { level: 4, comment: "良い" }, q2: { level: 3 } },
      overallComment: "総評",
      version: 0,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 1, updatedAt: NOW });
  });

  it.each([
    ["評価が 0", { items: { q1: { level: 0 } }, version: 0 }],
    ["評価が小数", { items: { q1: { level: 2.5 } }, version: 0 }],
    ["段階を超える（3 段階で 4）", { items: { q2: { level: 4 } }, version: 0 }],
    ["コメント欄の無い問題へのコメント", { items: { q2: { comment: "x" } }, version: 0 }],
    // Step 10 より前の点数は受け付けない
    ["点数", { items: { q1: { score: 1 } }, version: 0 }],
    ["存在しない問題", { items: { zz: { level: 1 } }, version: 0 }],
    ["version なし", { items: {} }],
  ])("%s は 400", async (_, body) => {
    setup([assigned]);
    expect((await send("PUT", "/attempts/at1/grade", body)).status).toBe(400);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("形式エラーは不正な項目のパスをログに出す（値は出さない）", async () => {
    setup([assigned]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const res = await send("PUT", "/attempts/at1/grade", {
        items: { q1: { level: -12345 } },
        version: 0,
      });
      expect(res.status).toBe(400);
      const lines = log.mock.calls.map((c) => String(c[0]));
      const line = lines.find((l) => l.includes("client_error"));
      expect(JSON.parse(line ?? "{}")).toMatchObject({
        code: "VALIDATION",
        detail: "items.q1.level",
      });
      expect(lines.join("\n")).not.toContain("-12345");
    } finally {
      log.mockRestore();
    }
  });

  it("確定済みは 409 INVALID_STATE", async () => {
    setup([{ ...assigned, status: "DONE" }]);
    const res = await send("PUT", "/attempts/at1/grade", { items: {}, version: 1 });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: { code: "INVALID_STATE", message: "採点は確定済みのため変更できません" },
    });
  });
});

describe("POST /attempts/:id/answers/:qid/download-url", () => {
  it("提出ファイルの署名付き URL を返す", async () => {
    setup([
      assigned,
      {
        SK: "ANS#q1",
        qid: "q1",
        content: { fileKey: "attempts/at1/q1/u/a.zip", fileName: "a.zip" },
        version: 1,
        updatedAt: NOW,
      },
    ]);
    const res = await call("/attempts/at1/answers/q1/download-url", { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "https://bucket.s3.amazonaws.com/signed" });
  });
});

describe("GET /assignments", () => {
  it("自分の担当の、提出済み以降の受験を返す（候補者の sub・email は含めない）", async () => {
    setup([]);
    ddbMock
      .on(QueryCommand, { IndexName: "GSI1" })
      .resolves({ Items: [{ ...assigned, attemptId: "at1" }] })
      .on(GetCommand, { Key: { PK: "ATTEMPT#at1", SK: "META" } })
      .resolves({ Item: attempt });
    const res = await call("/assignments");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual([
      {
        attemptId: "at1",
        examTitle: "課題",
        candidateName: "山田",
        submittedAt: "2026-11-03T00:00:00.000Z",
        assignedAt: NOW,
        assignmentStatus: "ASSIGNED",
      },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/cand@example\.com|"cand"/);
    expect(
      ddbMock.commandCalls(QueryCommand).find((c) => c.args[0].input.IndexName === "GSI1")?.args[0]
        .input.ExpressionAttributeValues,
    ).toMatchObject({ ":pk": "GRADER#g1" });
  });
});

describe("POST /attempts/:id/grade/finalize", () => {
  it("版の指定がない・0 なら 400 で、書き込まない", async () => {
    // 保存済みの採点がある（版の確認がなければ、確定に進んでしまう状態）
    setup([
      { ...assigned, status: "DRAFT" },
      {
        SK: "GRADE#g1",
        graderSub: "g1",
        items: {},
        overallComment: "",
        version: 1,
        updatedAt: NOW,
      },
    ]);
    for (const body of [{}, { version: 0 }, { version: 1.5 }]) {
      expect((await send("POST", "/attempts/at1/grade/finalize", body)).status).toBe(400);
    }
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });
});

describe("割り当てのない採点者", () => {
  it("評価の保存・確定は 409 で、書き込まない", async () => {
    setup([]);
    const save = await send("PUT", "/attempts/at1/grade", { items: {}, version: 0 });
    expect(save.status).toBe(409);
    expect(await save.json()).toMatchObject({ error: { code: "INVALID_STATE" } });
    const finalize = await send("POST", "/attempts/at1/grade/finalize", { version: 1 });
    expect(finalize.status).toBe(409);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("提出ファイルの URL を発行する（docs/design.md §15.4）", async () => {
    setup([
      {
        SK: "ANS#q1",
        qid: "q1",
        content: { fileKey: "attempts/at1/q1/u/a.zip", fileName: "a.zip" },
        version: 1,
        updatedAt: NOW,
      },
    ]);
    const res = await call("/attempts/at1/answers/q1/download-url", { method: "POST" });
    expect(res.status).toBe(200);
    expect(files.createDownloadUrl).toHaveBeenCalledWith("attempts/at1/q1/u/a.zip", "a.zip");
  });
});
