import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { getExamVersion, loadExamDir, parseExamDefinition, publishExam } from "./exams.js";

function makeExamDir(examJson: object, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "exam-"));
  writeFileSync(join(dir, "exam.json"), JSON.stringify(examJson));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}

const validJson = {
  examId: "sample-2026",
  title: "サンプル",
  intro: "intro.md",
  questions: [
    { qid: "q1", type: "text", body: "q1.md", evaluation: { scale: 3, comment: false } },
    {
      qid: "q2",
      type: "choice",
      body: "q2.md",
      options: [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ],
    },
  ],
};
const validFiles = { "intro.md": "# 説明", "q1.md": "問1", "q2.md": "問2" };

describe("loadExamDir", () => {
  it("本文ファイルを展開し、既定値を補う", async () => {
    const def = await loadExamDir(makeExamDir(validJson, validFiles));
    expect(def.intro).toBe("# 説明");
    expect(def.questions[0]).toMatchObject({
      body: "問1",
      maxLength: 20000,
      evaluation: { scale: 3, comment: false },
    });
    // 評価の設定を省略したら 5 段階・コメントあり（docs/design.md §15.2）
    expect(def.questions[1]).toMatchObject({
      multiple: false,
      evaluation: { scale: 5, comment: true },
    });
  });

  it("課題ディレクトリ外のファイル参照は拒否する", async () => {
    const dir = makeExamDir({ ...validJson, intro: "../outside.md" }, validFiles);
    await expect(loadExamDir(dir)).rejects.toThrow("課題ディレクトリ内");
  });

  it("存在しないファイル参照はエラー", async () => {
    const dir = makeExamDir({ ...validJson, intro: "nope.md" }, validFiles);
    await expect(loadExamDir(dir)).rejects.toThrow("読み込めません");
  });
});

describe("parseExamDefinition", () => {
  const base = { examId: "e", title: "t", intro: "", questions: [] as object[] };
  const choice = (extra: object) => ({
    qid: "q1",
    type: "choice",
    body: "b",
    options: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ],
    ...extra,
  });

  it.each([
    ["問題なし", { ...base }],
    ["qid 重複", { ...base, questions: [choice({}), choice({})] }],
    ["未知の項目", { ...base, questions: [choice({ foo: 1 })] }],
    // 配点・正解・採点基準（rubric）は無くした（docs/design.md §15.2）
    ["採点情報（rubric）", { ...base, questions: [choice({ rubric: { correct: ["a"] } })] }],
    [
      "段階が 3・5 以外",
      { ...base, questions: [choice({ evaluation: { scale: 4, comment: true } })] },
    ],
    ["評価の設定の項目が足りない", { ...base, questions: [choice({ evaluation: { scale: 5 } })] }],
    [
      "評価の設定に未知の項目",
      { ...base, questions: [choice({ evaluation: { scale: 5, comment: true, points: 1 } })] },
    ],
    [
      "zip 以外の拡張子",
      {
        ...base,
        questions: [{ qid: "q", type: "file", body: "b", file: { extensions: [".tar"] } }],
      },
    ],
    ["examId の形式", { ...base, examId: "Bad_ID", questions: [choice({})] }],
    // 提出ファイルの上限は 20 MB まで（docs/design.md §5.2）
    [
      "ファイルの最大サイズが 20 MB 超",
      { ...base, questions: [{ qid: "q", type: "file", body: "b", file: { maxSizeMB: 21 } }] },
    ],
  ])("%s はエラー", (_, input) => {
    expect(() => parseExamDefinition(input)).toThrow("課題定義が不正です");
  });
});

describe("getExamVersion", () => {
  it("Step 10 より前の版（rubric あり・評価の設定なし）は、rubric を除き、省略時の設定を入れて返す", async () => {
    // publishExam のテストと DynamoDB のモックを分けるため、send だけを持つ偽物にする
    const send = async () => ({
      Item: {
        definition: {
          examId: "old",
          title: "古い課題",
          intro: "",
          questions: [
            {
              qid: "q1",
              type: "text",
              body: "b",
              maxLength: 10,
              rubric: { body: "基準", points: 10 },
            },
            {
              qid: "q2",
              type: "text",
              body: "b",
              maxLength: 10,
              evaluation: { scale: 3, comment: false },
            },
          ],
        },
      },
    });
    const ddb = { send } as unknown as DynamoDBDocumentClient;
    const def = await getExamVersion({ ddb, tableName: "t" }, "old-version-test", 1);
    expect(def?.questions[0]).toEqual({
      qid: "q1",
      type: "text",
      body: "b",
      maxLength: 10,
      evaluation: { scale: 5, comment: true },
    });
    expect(def?.questions[1]?.evaluation).toEqual({ scale: 3, comment: false });
    // 今の形にした定義は、公開の検証も通る
    expect(() => parseExamDefinition(def)).not.toThrow();
  });
});

describe("publishExam", () => {
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "ap-northeast-1" }));
  const ddbMock = mockClient(ddb);
  const deps = {
    ddb,
    tableName: "t",
    auditTableName: "audit",
    actor: { type: "iam" as const, arn: "arn:aws:iam::123456789012:user/test" },
    now: () => new Date("2026-11-20T00:00:00Z"),
  };
  const def = parseExamDefinition({
    examId: "e1",
    title: "t",
    intro: "",
    questions: [{ qid: "q1", type: "text", body: "b" }],
  });

  beforeEach(() => ddbMock.reset());

  it("初回は v1 を作成する", async () => {
    ddbMock.on(GetCommand).resolves({});
    await expect(publishExam(deps, def)).resolves.toEqual({
      kind: "published",
      examId: "e1",
      version: 1,
    });
    const items = ddbMock.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems;
    // META が無い、または管理画面で作った未公開の課題（版の番号が無い）
    expect(items?.[0]?.Put?.ConditionExpression).toBe("attribute_not_exists(latestVersion)");
    expect(items?.[1]?.Put?.Item).toMatchObject({
      PK: "EXAM#e1",
      SK: "V#000001",
      version: 1,
      title: "t",
    });
    // 同じトランザクションで監査ログを書く
    expect(items?.[2]?.Put?.TableName).toBe("audit");
    expect(items?.[2]?.Put?.Item).toMatchObject({
      action: "exam.publish",
      target: { type: "exam", id: "e1" },
      detail: { version: 1 },
      status: "SUCCEEDED",
    });
  });

  it("内容が変わっていれば次の版を作成する（META の版を条件にする）", async () => {
    ddbMock
      .on(GetCommand, { Key: { PK: "EXAM#e1", SK: "META" } })
      .resolves({ Item: { latestVersion: 3 } })
      .on(GetCommand, { Key: { PK: "EXAM#e1", SK: "V#000003" } })
      .resolves({ Item: { definition: { ...def, title: "旧" } } });
    await expect(publishExam(deps, def)).resolves.toMatchObject({ version: 4 });
    const meta = ddbMock.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems?.[0];
    expect(meta?.Put?.ExpressionAttributeValues).toEqual({ ":prev": 3 });
  });

  it("最新版と同一内容なら投入しない（DynamoDB から読み戻した項目順の違いは無視）", async () => {
    // DynamoDB の Map は項目順を保持しない。キーの順序を逆にして返す
    const reversed = (o: object): unknown =>
      Array.isArray(o)
        ? o.map((x) => (x && typeof x === "object" ? reversed(x) : x))
        : Object.fromEntries(
            Object.entries(o)
              .reverse()
              .map(([k, v]) => [k, v && typeof v === "object" ? reversed(v) : v]),
          );
    ddbMock
      .on(GetCommand, { Key: { PK: "EXAM#e1", SK: "META" } })
      .resolves({ Item: { latestVersion: 5 } })
      .on(GetCommand, { Key: { PK: "EXAM#e1", SK: "V#000005" } })
      .resolves({ Item: { definition: reversed(def) } });
    await expect(publishExam({ ...deps }, def)).resolves.toEqual({
      kind: "unchanged",
      examId: "e1",
      version: 5,
    });
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });
});
