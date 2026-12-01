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
import type { AttemptRecord } from "./attempts.js";
import { NotFoundError, StateError, ValidationError, VersionConflictError } from "./errors.js";
import { parseExamDefinition } from "./exams.js";
import {
  assignGraders,
  createGraderDownloadUrl,
  finalizeGrade,
  getGraderView,
  listAssignmentsForGrader,
  listAttemptsForGrader,
  saveGrade,
  validateGradeItems,
} from "./grading.js";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "ap-northeast-1" }));
const ddbMock = mockClient(ddb);
const NOW = "2026-11-22T03:00:00.000Z";
const files = {
  createUploadPost: vi.fn(),
  inspect: vi.fn(),
  delete: vi.fn(),
  createDownloadUrl: vi.fn(async (key: string, name: string) => `https://dl/${key}?n=${name}`),
};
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
        { qid: "q1", type: "text", body: "b", evaluation: { scale: 5, comment: true } },
        { qid: "q2", type: "file", body: "b", evaluation: { scale: 3, comment: false } },
      ],
    },
  ],
});
const attempt: AttemptRecord = {
  attemptId: "at1",
  candidateSub: "cand",
  candidateName: "山田",
  examId: "ex",
  examVersion: 903,
  examTitle: "課題",
  status: "SUBMITTED",
  issuedAt: "2026-11-01T00:00:00.000Z",
  deadlineAt: "2026-11-30T14:59:59.999Z",
  startedAt: "2026-11-02T00:00:00.000Z",
  submittedAt: "2026-11-03T00:00:00.000Z",
};
const assignment = (sub: string, status = "ASSIGNED") => ({
  SK: `ASSIGN#${sub}`,
  graderSub: sub,
  graderName: `採点者${sub}`,
  assignedAt: "2026-11-04T00:00:00.000Z",
  status,
});
const grade = (sub: string, version = 1) => ({
  SK: `GRADE#${sub}`,
  graderSub: sub,
  items: { q1: { level: 4, comment: `${sub} のコメント` }, q2: { level: 2 } },
  overallComment: "",
  version,
  updatedAt: NOW,
});

function withBundle(a: Partial<AttemptRecord> = {}, children: Record<string, unknown>[] = []) {
  ddbMock
    .on(QueryCommand, { KeyConditionExpression: "PK = :pk" })
    .resolves({ Items: [{ SK: "META", ...attempt, ...a }, ...children] })
    .on(GetCommand, { Key: { PK: "EXAM#ex", SK: "V#000903" } })
    .resolves({ Item: { definition: exam } })
    .on(GetCommand, { Key: { PK: "ATTEMPT#at1", SK: "META" } })
    .resolves({ Item: { ...attempt, ...a } });
}
const txCanceled = (codes: string[]) =>
  Object.assign(new Error("x"), {
    name: "TransactionCanceledException",
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

beforeEach(() => {
  ddbMock.reset();
  vi.clearAllMocks();
});

describe("assignGraders", () => {
  const grader = {
    sub: "g1",
    email: "g1@example.com",
    name: "採点 一郎",
    role: "grader",
    disabled: false,
  };
  const withGrader = (u: Record<string, unknown> = grader) =>
    ddbMock.on(QueryCommand, { IndexName: "GSI1" }).resolves({ Items: [u] });

  it("割り当てを作成し、受験の状態を条件にする（email は保存しない）", async () => {
    withBundle();
    withGrader();
    ddbMock.on(TransactWriteCommand).resolves({});
    const res = await assignGraders(deps, { attemptId: "at1", graderEmails: ["G1@example.com"] });
    expect(res.assigned.map((g) => g.sub)).toEqual(["g1"]);
    const items = ddbMock.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems;
    expect(items?.[0]?.Put?.Item).toMatchObject({
      PK: "ATTEMPT#at1",
      SK: "ASSIGN#g1",
      GSI1PK: "GRADER#g1",
      graderName: "採点 一郎",
      candidateName: "山田",
      status: "ASSIGNED",
    });
    expect(JSON.stringify(items?.[0]?.Put?.Item)).not.toContain("@");
    // 読んだ後に状態や割り当て数が変わっていたら書かない（同時実行の検出）
    expect(items?.[0]?.Put?.ConditionExpression).toBe("attribute_not_exists(PK)");
    expect(items?.[1]?.Update?.ConditionExpression).toBe(
      "#s = :cur AND (attribute_not_exists(assignmentCount) OR assignmentCount = :prev)",
    );
    expect(items?.[1]?.Update?.ExpressionAttributeValues).toEqual({
      ":cur": "SUBMITTED",
      ":prev": 0,
      ":count": 1,
    });
    // 同じトランザクションで監査ログを書く（採点者は sub のみ）
    expect(items?.[2]?.Put?.Item).toMatchObject({
      action: "attempt.assign",
      target: { type: "attempt", id: "at1" },
      detail: { graderSub: "g1" },
    });
    expect(JSON.stringify(items?.[2]?.Put?.Item)).not.toMatch(/@|山田|採点 一郎/);
  });

  it("採点完了（GRADED）の受験に追加したら GRADING に戻す", async () => {
    withBundle({ status: "GRADED" });
    withGrader();
    ddbMock.on(TransactWriteCommand).resolves({});
    await assignGraders(deps, { attemptId: "at1", graderEmails: ["g1@example.com"] });
    const items = ddbMock.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems;
    expect(items?.[1]?.Update?.ExpressionAttributeValues).toMatchObject({
      ":cur": "GRADED",
      ":next": "GRADING",
    });
  });

  it("GRADED の受験に 2 人まとめて追加すると、2 人目は GRADING を条件にする", async () => {
    withBundle({ status: "GRADED" }, [assignment("g0", "DONE")]);
    ddbMock
      .on(QueryCommand, {
        IndexName: "GSI1",
        ExpressionAttributeValues: { ":pk": "EMAIL#g1@example.com" },
      })
      .resolves({ Items: [grader] })
      .on(QueryCommand, {
        IndexName: "GSI1",
        ExpressionAttributeValues: { ":pk": "EMAIL#g2@example.com" },
      })
      .resolves({ Items: [{ ...grader, sub: "g2", email: "g2@example.com" }] });
    ddbMock.on(TransactWriteCommand).resolves({});
    const res = await assignGraders(deps, {
      attemptId: "at1",
      graderEmails: ["g1@example.com", "g2@example.com"],
    });
    expect(res.assigned.map((g) => g.sub)).toEqual(["g1", "g2"]);
    const calls = ddbMock.commandCalls(TransactWriteCommand);
    expect(
      calls[0]?.args[0].input.TransactItems?.[1]?.Update?.ExpressionAttributeValues,
    ).toMatchObject({
      ":cur": "GRADED",
      ":next": "GRADING",
      ":prev": 1,
      ":count": 2,
    });
    expect(calls[1]?.args[0].input.TransactItems?.[1]?.Update?.ExpressionAttributeValues).toEqual({
      ":cur": "GRADING",
      ":prev": 2,
      ":count": 3,
    });
  });

  it("書き込み時に、同じ採点者が別の操作で割り当て済みなら skipped", async () => {
    withBundle();
    withGrader();
    ddbMock
      .on(TransactWriteCommand)
      .rejects(txCanceled(["ConditionalCheckFailed", "None", "None"]));
    const res = await assignGraders(deps, { attemptId: "at1", graderEmails: ["g1@example.com"] });
    expect(res.assigned).toEqual([]);
    expect(res.skipped.map((g) => g.sub)).toEqual(["g1"]);
  });

  it("まとめて割り当てる途中で 1 人が別の操作で割り当てられても、読み直して残りを割り当てる", async () => {
    const g = (sub: string) => ({ ...grader, sub, email: `${sub}@example.com` });
    for (const sub of ["g1", "g2", "g3"]) {
      ddbMock
        .on(QueryCommand, {
          IndexName: "GSI1",
          ExpressionAttributeValues: { ":pk": `EMAIL#${sub}@example.com` },
        })
        .resolves({ Items: [g(sub)] });
    }
    withBundle();
    let call = 0;
    ddbMock.on(TransactWriteCommand).callsFake(() => {
      call += 1;
      if (call !== 2) return {};
      // 2 人目（g2）は、別の操作が先に割り当てた（割り当て数は 1 → 2 → 3 になっている）
      withBundle({}, [assignment("g1"), assignment("g2"), assignment("gx")]);
      throw txCanceled(["ConditionalCheckFailed", "None", "None"]);
    });
    const res = await assignGraders(deps, {
      attemptId: "at1",
      graderEmails: ["g1@example.com", "g2@example.com", "g3@example.com"],
    });
    expect(res.assigned.map((u) => u.sub)).toEqual(["g1", "g3"]);
    expect(res.skipped.map((u) => u.sub)).toEqual(["g2"]);
    const calls = ddbMock.commandCalls(TransactWriteCommand);
    expect(calls).toHaveLength(3);
    // 3 人目は、読み直した割り当て数を条件にする
    expect(calls[2]?.args[0].input.TransactItems?.[1]?.Update?.ExpressionAttributeValues).toEqual({
      ":cur": "SUBMITTED",
      ":prev": 3,
      ":count": 4,
    });
  });

  describe("まとめて割り当てる途中で読み直したとき", () => {
    const g = (sub: string) => ({ ...grader, sub, email: `${sub}@example.com` });
    const withGraders = (...subs: string[]) => {
      for (const sub of subs) {
        ddbMock
          .on(QueryCommand, {
            IndexName: "GSI1",
            ExpressionAttributeValues: { ":pk": `EMAIL#${sub}@example.com` },
          })
          .resolves({ Items: [g(sub)] });
      }
    };
    const emails = (...subs: string[]) => subs.map((sub) => `${sub}@example.com`);

    it("取消・期限切れになっていたら、残りを割り当てない", async () => {
      withGraders("g1", "g2", "g3");
      for (const latest of [
        { status: "CANCELED" as const },
        { status: "IN_PROGRESS" as const, deadlineAt: "2026-11-21T14:59:59.999Z" },
      ]) {
        ddbMock.resetHistory();
        withBundle({ status: "IN_PROGRESS" });
        let call = 0;
        ddbMock.on(TransactWriteCommand).callsFake(() => {
          call += 1;
          if (call !== 2) return {};
          withBundle(latest, [assignment("g1"), assignment("g2")]);
          throw txCanceled(["ConditionalCheckFailed", "None", "None"]);
        });
        await expect(
          assignGraders(deps, { attemptId: "at1", graderEmails: emails("g1", "g2", "g3") }),
        ).rejects.toMatchObject({ reason: "INVALID" });
        expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(2);
      }
    });

    it("読み直した割り当てで、別の操作が先に割り当てた残りの採点者は書かずに skipped", async () => {
      withGraders("g1", "g2", "g3");
      withBundle();
      ddbMock.on(TransactWriteCommand).callsFake(() => {
        withBundle({}, [assignment("g1"), assignment("g2"), assignment("g3")]);
        throw txCanceled(["ConditionalCheckFailed", "None", "None"]);
      });
      const res = await assignGraders(deps, {
        attemptId: "at1",
        graderEmails: emails("g1", "g2", "g3"),
      });
      expect(res.assigned).toEqual([]);
      expect(res.skipped.map((u) => u.sub)).toEqual(["g1", "g2", "g3"]);
      expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
    });
  });

  it("書き込み時に受験の状態・割り当て数が変わっていたら StateError", async () => {
    withBundle();
    withGrader();
    ddbMock
      .on(TransactWriteCommand)
      .rejects(txCanceled(["None", "ConditionalCheckFailed", "None"]));
    await expect(
      assignGraders(deps, { attemptId: "at1", graderEmails: ["g1@example.com"] }),
    ).rejects.toMatchObject({ reason: "INVALID" });
  });

  it("割り当て済みの採点者は skipped", async () => {
    withBundle({}, [assignment("g1")]);
    withGrader();
    const res = await assignGraders(deps, { attemptId: "at1", graderEmails: ["g1@example.com"] });
    expect(res.skipped.map((g) => g.sub)).toEqual(["g1"]);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("期限切れ・取消の受験には割り当てない", async () => {
    withGrader();
    withBundle({ status: "IN_PROGRESS", deadlineAt: "2026-11-20T14:59:59.999Z" });
    await expect(
      assignGraders(deps, { attemptId: "at1", graderEmails: ["g1@example.com"] }),
    ).rejects.toBeInstanceOf(StateError);
    withBundle({ status: "CANCELED" });
    await expect(
      assignGraders(deps, { attemptId: "at1", graderEmails: ["g1@example.com"] }),
    ).rejects.toBeInstanceOf(StateError);
  });

  it("候補者・無効化された採点者は割り当てられない", async () => {
    withBundle();
    withGrader({ ...grader, role: "candidate" });
    await expect(
      assignGraders(deps, { attemptId: "at1", graderEmails: ["g1@example.com"] }),
    ).rejects.toBeInstanceOf(ValidationError);
    withGrader({ ...grader, disabled: true });
    await expect(
      assignGraders(deps, { attemptId: "at1", graderEmails: ["g1@example.com"] }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("listAssignmentsForGrader", () => {
  it("提出済み以降の受験だけを返す", async () => {
    ddbMock
      .on(QueryCommand)
      .resolves({
        Items: [
          { ...assignment("g1"), attemptId: "a-sub" },
          { ...assignment("g1"), attemptId: "a-prog" },
        ],
      })
      .on(GetCommand, { Key: { PK: "ATTEMPT#a-sub", SK: "META" } })
      .resolves({ Item: { ...attempt, attemptId: "a-sub" } })
      .on(GetCommand, { Key: { PK: "ATTEMPT#a-prog", SK: "META" } })
      .resolves({ Item: { ...attempt, attemptId: "a-prog", status: "IN_PROGRESS" } });
    const res = await listAssignmentsForGrader(deps, "g1");
    expect(res.map((r) => r.attemptId)).toEqual(["a-sub"]);
    expect(res[0]).toMatchObject({ candidateName: "山田", assignmentStatus: "ASSIGNED" });
    expect(res[0]).not.toHaveProperty("candidateSub");
  });

  it("索引から別の採点者の割り当てが返っても、含めず、その受験も読まない", async () => {
    ddbMock
      .on(QueryCommand)
      .resolves({ Items: [{ ...assignment("g2"), attemptId: "a-other" }] })
      .on(GetCommand)
      .resolves({ Item: { ...attempt, attemptId: "a-other" } });
    expect(await listAssignmentsForGrader(deps, "g1")).toEqual([]);
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });
});

describe("getGraderView", () => {
  it("自分の評価と、ほかの採点者の確定した評価を返す。下書きの評価は返さず、状態だけ（docs/design.md §15.4）", async () => {
    withBundle({ status: "GRADING" }, [
      assignment("g1", "DRAFT"),
      assignment("g2", "DONE"),
      assignment("g3", "DRAFT"),
      grade("g1"),
      { ...grade("g2"), finalizedAt: NOW },
      grade("g3"),
    ]);
    const view = await getGraderView(deps, "at1", "g1");
    expect(view.grade?.graderSub).toBe("g1");
    expect(view.exam.sections[0]?.questions[0]?.evaluation).toEqual({ scale: 5, comment: true });
    expect(view.others.map((o) => [o.graderSub, o.status, o.grade?.graderSub])).toEqual([
      ["g2", "DONE", "g2"],
      ["g3", "DRAFT", undefined],
    ]);
    expect(JSON.stringify(view)).not.toContain("g3 のコメント");
  });

  it("ほかの採点者は割り当てた順に並べる", async () => {
    withBundle({ status: "GRADING" }, [
      assignment("g1"),
      // 読み込みは SK（sub）の順なので、g2 が先に来る。割り当てたのは g9 が先
      { ...assignment("g2"), assignedAt: "2026-11-05T00:00:00.000Z" },
      { ...assignment("g9"), assignedAt: "2026-11-04T00:00:00.000Z" },
    ]);
    const view = await getGraderView(deps, "at1", "g1");
    expect(view.others.map((o) => o.graderSub)).toEqual(["g9", "g2"]);
  });

  it("割り当てが DONE でも、評価に確定の日時が無ければ見せない（確定は両方で確かめる）", async () => {
    withBundle({ status: "GRADING" }, [assignment("g1"), assignment("g2", "DONE"), grade("g2")]);
    const view = await getGraderView(deps, "at1", "g1");
    expect(view.others).toEqual([{ graderSub: "g2", graderName: "採点者g2", status: "DONE" }]);
  });

  it("割り当てが無くても見られる（評価は無く、ほかの採点者の確定した評価だけ）", async () => {
    withBundle({ status: "GRADING" }, [
      assignment("g2", "DONE"),
      { ...grade("g2"), finalizedAt: NOW },
    ]);
    const view = await getGraderView(deps, "at1", "g1");
    expect(view.assignment).toBeUndefined();
    expect(view.grade).toBeUndefined();
    expect(view.others[0]?.grade?.items.q1).toEqual({ level: 4, comment: "g2 のコメント" });
  });

  it("Step 10 より前の採点（点数）は、点数を読まずに古い採点として印を付ける", async () => {
    withBundle({}, [
      assignment("g1", "DONE"),
      { ...grade("g1"), items: { q1: { score: 8, comment: "古い" } }, finalizedAt: NOW },
    ]);
    const view = await getGraderView(deps, "at1", "g1");
    expect(view.grade).toMatchObject({ legacy: true, items: { q1: { comment: "古い" } } });
    expect(JSON.stringify(view.grade)).not.toContain("score");
  });

  it.each([
    ["提出前", { status: "IN_PROGRESS" as const }, [assignment("g1")]],
    // 割り当てがあっても、採点の対象でない受験は見せない
    ["取り消された", { status: "CANCELED" as const }, [assignment("g1")]],
    ["期限切れの", { status: "EXPIRED" as const }, [assignment("g1")]],
  ])("%s受験は NotFound", async (_, a, children) => {
    withBundle(a, children);
    await expect(getGraderView(deps, "at1", "g1")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("割り当てのない採点者", () => {
  it("評価の保存・確定は StateError で、書き込まない", async () => {
    withBundle({}, [assignment("g2")]);
    await expect(
      saveGrade(deps, {
        attemptId: "at1",
        graderSub: "g1",
        items: {},
        overallComment: "",
        version: 0,
      }),
    ).rejects.toThrow("割り当てられていない受験は評価できません");
    await expect(
      finalizeGrade(deps, { attemptId: "at1", graderSub: "g1", version: 1 }),
    ).rejects.toBeInstanceOf(StateError);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });
});

describe("listAttemptsForGrader", () => {
  const meta = (id: string, status: string) => ({
    PK: `ATTEMPT#${id}`,
    SK: "META",
    ...attempt,
    attemptId: id,
    status,
    GSI2PK: `STATUS#${status}`,
    GSI2SK: attempt.deadlineAt,
    assignmentCount: 1,
  });

  it("提出済み以降の受験に自分の割り当ての状態を添え、候補者の sub を含めない", async () => {
    ddbMock
      .on(QueryCommand, { IndexName: "GSI2" })
      .callsFake((i) => ({
        Items:
          i.ExpressionAttributeValues[":pk"] === "STATUS#GRADING" ? [meta("a1", "GRADING")] : [],
      }))
      .on(GetCommand)
      .resolves({})
      .on(GetCommand, { Key: { PK: "ATTEMPT#a1", SK: "ASSIGN#g1" } })
      .resolves({
        Item: {
          graderSub: "g1",
          attemptId: "a1",
          status: "DRAFT",
          assignedAt: NOW,
          graderName: "g1",
        },
      });
    const page = await listAttemptsForGrader(deps, "g1", {});
    // 自分の割り当ては、ページに出た受験の分だけ強い整合性で読む（索引を全件読まない）
    expect(ddbMock.commandCalls(GetCommand)[0]?.args[0].input).toMatchObject({
      Key: { PK: "ATTEMPT#a1", SK: "ASSIGN#g1" },
      ConsistentRead: true,
    });
    expect(
      ddbMock.commandCalls(QueryCommand).filter((c) => c.args[0].input.IndexName === "GSI1"),
    ).toHaveLength(0);
    expect(page.items).toEqual([
      {
        attemptId: "a1",
        examTitle: "課題",
        candidateName: "山田",
        status: "GRADING",
        submittedAt: attempt.submittedAt,
        assignmentStatus: "DRAFT",
      },
    ]);
    expect(JSON.stringify(page)).not.toContain('"cand"');
  });

  it("提出前・期限切れ・取消の状態は指定できない", async () => {
    for (const status of ["NOT_STARTED", "IN_PROGRESS", "EXPIRED", "CANCELED"] as const) {
      await expect(listAttemptsForGrader(deps, "g1", { status })).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
  });
});

describe("validateGradeItems", () => {
  it("存在しない問題はエラー、空のコメントは落とす。段階の上限ちょうどは受け付ける", () => {
    expect(() => validateGradeItems(exam, { zz: { level: 1 } })).toThrow("存在しない");
    expect(validateGradeItems(exam, { q1: { level: 5, comment: "" }, q2: { level: 3 } })).toEqual({
      q1: { level: 5 },
      q2: { level: 3 },
    });
    // 評価の無い問題（コメントだけ・何も無し）も下書きとして保存できる
    expect(validateGradeItems(exam, { q1: { comment: "途中" }, q2: {} })).toEqual({
      q1: { comment: "途中" },
      q2: {},
    });
  });

  it.each([
    ["0", { q1: { level: 0 } }, "q1 の評価は 1〜5"],
    ["段階を超える（5 段階で 6）", { q1: { level: 6 } }, "q1 の評価は 1〜5"],
    ["段階を超える（3 段階で 4）", { q2: { level: 4 } }, "q2 の評価は 1〜3"],
    ["小数", { q1: { level: 2.5 } }, "q1 の評価は 1〜5"],
    [
      "コメント欄の無い問題へのコメント",
      { q2: { level: 1, comment: "x" } },
      "q2 にはコメント欄がありません",
    ],
  ])("%s は拒否する", (_, items, message) => {
    expect(() => validateGradeItems(exam, items)).toThrow(message);
  });
});

describe("saveGrade", () => {
  const save = (version = 0) =>
    saveGrade(deps, {
      attemptId: "at1",
      graderSub: "g1",
      items: { q1: { level: 5, comment: "良い" } },
      overallComment: "全体",
      version,
    });

  it("割り当てを DRAFT、受験を GRADING にして採点を保存する", async () => {
    withBundle({}, [assignment("g1")]);
    ddbMock.on(TransactWriteCommand).resolves({});
    await expect(save()).resolves.toEqual({ version: 1, updatedAt: NOW });
    const items = ddbMock.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems;
    expect(items?.[0]?.Update?.ConditionExpression).toBe("attribute_exists(PK) AND #s <> :done");
    expect(items?.[1]?.Put?.Item).toMatchObject({
      SK: "GRADE#g1",
      items: { q1: { level: 5, comment: "良い" } },
      overallComment: "全体",
      version: 1,
    });
    expect(items?.[1]?.Put?.ConditionExpression).toBe("attribute_not_exists(PK)");
    // 提出済み・採点中の受験だけを採点できる（取消・期限切れなどには書かない）
    expect(items?.[2]?.Update?.ConditionExpression).toBe("#s IN (:submitted, :grading)");
    expect(items?.[2]?.Update?.ExpressionAttributeValues).toMatchObject({
      ":submitted": "SUBMITTED",
      ":grading": "GRADING",
    });
  });

  it("2 回目以降は読み込んだ版を条件にする", async () => {
    withBundle({ status: "GRADING" }, [assignment("g1", "DRAFT"), grade("g1")]);
    ddbMock.on(TransactWriteCommand).resolves({});
    await expect(save(1)).resolves.toEqual({ version: 2, updatedAt: NOW });
    const items = ddbMock.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems;
    expect(items?.[1]?.Put?.ConditionExpression).toBe("version = :expected");
    expect(items?.[1]?.Put?.ExpressionAttributeValues).toEqual({ ":expected": 1 });
  });

  it("書き込み時に受験の状態が変わっていたら StateError", async () => {
    withBundle({}, [assignment("g1")]);
    ddbMock
      .on(TransactWriteCommand)
      .rejects(txCanceled(["None", "None", "ConditionalCheckFailed"]));
    const err = await save().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StateError);
    expect(err).toMatchObject({ reason: "INVALID" });
  });

  it("確定済みは書き込まずに拒否する", async () => {
    withBundle({}, [assignment("g1", "DONE")]);
    await expect(save()).rejects.toMatchObject({ reason: "ALREADY_FINALIZED" });
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("版の競合は VersionConflictError、書き込み時に確定済みなら ALREADY_FINALIZED", async () => {
    withBundle({}, [assignment("g1")]);
    ddbMock
      .on(TransactWriteCommand)
      .rejects(txCanceled(["None", "ConditionalCheckFailed", "None"]));
    await expect(save(1)).rejects.toBeInstanceOf(VersionConflictError);
    ddbMock
      .on(TransactWriteCommand)
      .rejects(txCanceled(["ConditionalCheckFailed", "None", "None"]));
    await expect(save(1)).rejects.toMatchObject({ reason: "ALREADY_FINALIZED" });
  });
});

describe("finalizeGrade", () => {
  it("下書きがなければ確定できない", async () => {
    withBundle({ status: "GRADING" }, [assignment("g1")]);
    await expect(
      finalizeGrade(deps, { attemptId: "at1", graderSub: "g1", version: 1 }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("評価していない問題があれば、書き込まずに拒否する", async () => {
    withBundle({ status: "GRADING" }, [
      assignment("g1", "DRAFT"),
      { ...grade("g1"), items: { q1: { level: 4, comment: "q2 は未評価" } } },
    ]);
    await expect(
      finalizeGrade(deps, { attemptId: "at1", graderSub: "g1", version: 1 }),
    ).rejects.toThrow("評価していない問題があります: q2");
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("読み込んだ採点が画面で見ていた版と違えば、評価を確かめる前に VersionConflictError", async () => {
    // 画面の版（1）より新しい版（2）が保存されていて、その版は未評価の問題がある
    withBundle({ status: "GRADING" }, [
      assignment("g1", "DRAFT"),
      { ...grade("g1", 2), items: { q1: { level: 4 } } },
    ]);
    await expect(
      finalizeGrade(deps, { attemptId: "at1", graderSub: "g1", version: 1 }),
    ).rejects.toBeInstanceOf(VersionConflictError);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("全員が確定したら受験を GRADED にする", async () => {
    withBundle({ status: "GRADING" }, [assignment("g1", "DRAFT"), grade("g1")]);
    ddbMock.on(TransactWriteCommand).callsFake(() => {
      // 確定後の再取得では DONE になっている
      withBundle({ status: "GRADING" }, [assignment("g1", "DONE"), grade("g1")]);
      return {};
    });
    ddbMock.on(UpdateCommand).resolves({});
    const res = await finalizeGrade(deps, { attemptId: "at1", graderSub: "g1", version: 1 });
    expect(res.attemptStatus).toBe("GRADED");
    const tx = ddbMock.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems;
    expect(tx?.[0]?.Update?.ConditionExpression).toBe("attribute_exists(PK) AND #s <> :done");
    expect(tx?.[1]?.Update?.ConditionExpression).toBe("version = :expected");
    expect(tx?.[1]?.Update?.ExpressionAttributeValues).toMatchObject({ ":expected": 1 });
    // 読み込んだ後に採点者が追加されていたら GRADED にしない
    const update = ddbMock.commandCalls(UpdateCommand)[0]?.args[0].input;
    expect(update?.ConditionExpression).toBe(
      "#s = :grading AND (attribute_not_exists(assignmentCount) OR assignmentCount = :count)",
    );
    expect(update?.ExpressionAttributeValues).toMatchObject({
      ":graded": "GRADED",
      ":grading": "GRADING",
      ":count": 1,
    });
  });

  it("読み込んだ後に採点者が追加されていたら GRADING のまま", async () => {
    withBundle({ status: "GRADING" }, [assignment("g1", "DRAFT"), grade("g1")]);
    ddbMock.on(TransactWriteCommand).callsFake(() => {
      withBundle({ status: "GRADING" }, [assignment("g1", "DONE"), grade("g1")]);
      return {};
    });
    // 割り当て数の条件が合わない（別の採点者が追加された）
    ddbMock
      .on(UpdateCommand)
      .rejects(Object.assign(new Error("failed"), { name: "ConditionalCheckFailedException" }));
    const res = await finalizeGrade(deps, { attemptId: "at1", graderSub: "g1", version: 1 });
    expect(res.attemptStatus).toBe("GRADING");
  });

  it("未確定の採点者が残っていれば GRADING のまま", async () => {
    withBundle({ status: "GRADING" }, [
      assignment("g1", "DRAFT"),
      assignment("g2", "DRAFT"),
      grade("g1"),
    ]);
    ddbMock.on(TransactWriteCommand).callsFake(() => {
      withBundle({ status: "GRADING" }, [
        assignment("g1", "DONE"),
        assignment("g2", "DRAFT"),
        grade("g1"),
      ]);
      return {};
    });
    const res = await finalizeGrade(deps, { attemptId: "at1", graderSub: "g1", version: 1 });
    expect(res.attemptStatus).toBe("GRADING");
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("画面で見ていた版から変わっていたら VersionConflictError、書き込み時に確定済みなら ALREADY_FINALIZED", async () => {
    const finalize = () => finalizeGrade(deps, { attemptId: "at1", graderSub: "g1", version: 1 });
    withBundle({ status: "GRADING" }, [assignment("g1", "DRAFT"), grade("g1")]);
    ddbMock.on(TransactWriteCommand).rejects(txCanceled(["None", "ConditionalCheckFailed"]));
    await expect(finalize()).rejects.toBeInstanceOf(VersionConflictError);
    ddbMock.on(TransactWriteCommand).rejects(txCanceled(["ConditionalCheckFailed", "None"]));
    await expect(finalize()).rejects.toMatchObject({ reason: "ALREADY_FINALIZED" });
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("確定済みは再確定できない", async () => {
    withBundle({ status: "GRADING" }, [assignment("g1", "DONE"), grade("g1")]);
    await expect(
      finalizeGrade(deps, { attemptId: "at1", graderSub: "g1", version: 1 }),
    ).rejects.toMatchObject({ reason: "ALREADY_FINALIZED" });
  });
});

describe("createGraderDownloadUrl", () => {
  it("割り当てられた受験の提出ファイルの URL を発行する", async () => {
    withBundle({}, [
      assignment("g1"),
      {
        SK: "ANS#q2",
        qid: "q2",
        content: { fileKey: "attempts/at1/q2/u/src.zip", fileName: "提出.zip" },
        version: 1,
        updatedAt: NOW,
      },
    ]);
    await expect(
      createGraderDownloadUrl(deps, { attemptId: "at1", graderSub: "g1", qid: "q2" }),
    ).resolves.toContain("attempts/at1/q2/u/src.zip");
    expect(files.createDownloadUrl).toHaveBeenCalledWith("attempts/at1/q2/u/src.zip", "提出.zip");
  });

  it("割り当ての無い採点者にも URL を発行する（docs/design.md §15.4）", async () => {
    withBundle({}, [
      assignment("g2"),
      {
        SK: "ANS#q2",
        qid: "q2",
        content: { fileKey: "attempts/at1/q2/u/src.zip", fileName: "提出.zip" },
        version: 1,
        updatedAt: NOW,
      },
    ]);
    await expect(
      createGraderDownloadUrl(deps, { attemptId: "at1", graderSub: "g1", qid: "q2" }),
    ).resolves.toContain("attempts/at1/q2/u/src.zip");
  });

  it("ファイルがなければ NotFound（割り当ての有無は問わない）", async () => {
    withBundle({}, [assignment("g1")]);
    await expect(
      createGraderDownloadUrl(deps, { attemptId: "at1", graderSub: "g1", qid: "q2" }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      createGraderDownloadUrl(deps, { attemptId: "at1", graderSub: "other", qid: "q2" }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
