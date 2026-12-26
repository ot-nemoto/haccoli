import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import type { ExamDraftDefinition } from "@provenix/shared";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { issueAttempt } from "./attempts.js";
import { NotFoundError, StateError, ValidationError, VersionConflictError } from "./errors.js";
import {
  ExamAlreadyExistsError,
  examProblems,
  getExamForEdit,
  listExamsWithDrafts,
  publishExamDraft,
  saveExamDraft,
} from "./exam-drafts.js";
import { parseExamDefinition, publishExam } from "./exams.js";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "ap-northeast-1" }));
const ddbMock = mockClient(ddb);
const NOW = "2026-11-28T03:00:00.000Z";
const deps = {
  ddb,
  tableName: "t",
  auditTableName: "audit",
  actor: { type: "admin" as const, sub: "sub-a", name: "管理 花子" },
  now: () => new Date(NOW),
};
const editor = { sub: "sub-a", name: "管理 花子" };

/** テーブル（PK|SK → アイテム）と監査ログ */
let table: Map<string, Record<string, unknown>>;
let audits: Record<string, unknown>[];
const keyOf = (k: { PK: unknown; SK: unknown }) => `${k.PK}|${k.SK}`;

function canceled(codes: (string | undefined)[]) {
  return Object.assign(new Error("canceled"), {
    name: "TransactionCanceledException",
    CancellationReasons: codes.map((Code) => ({ Code: Code ?? "None" })),
  });
}

/** exams.ts・exam-drafts.ts が使う条件式だけを評価する */
function holds(
  item: Record<string, unknown> | undefined,
  cond: string | undefined,
  values: Record<string, unknown> = {},
): boolean {
  if (!cond) return true;
  if (cond === "attribute_not_exists(PK)") return !item;
  if (cond === "attribute_not_exists(latestVersion)") return item?.latestVersion === undefined;
  if (cond === "latestVersion = :prev") return item?.latestVersion === values[":prev"];
  if (cond === "version = :expected") return item?.version === values[":expected"];
  throw new Error(`未対応の条件式: ${cond}`);
}

beforeEach(() => {
  ddbMock.reset();
  table = new Map();
  audits = [];
  ddbMock.on(GetCommand).callsFake((i) => ({ Item: table.get(keyOf(i.Key)) }));
  ddbMock.on(QueryCommand).callsFake((i) => ({
    Items: [...table.values()].filter((x) => x.PK === i.ExpressionAttributeValues[":pk"]),
  }));
  ddbMock.on(ScanCommand).callsFake((i) => ({
    Items: [...table.values()].filter((x) =>
      Object.values(i.ExpressionAttributeValues ?? {}).includes(x.type),
    ),
  }));
  ddbMock.on(TransactWriteCommand).callsFake((input) => {
    const items = input.TransactItems as Record<string, Record<string, unknown>>[];
    const codes = items.map((t) => {
      const op = (t.Put ?? t.Update) as Record<string, unknown>;
      if (op.TableName === "audit") return undefined;
      const key = keyOf((op.Item ?? op.Key) as { PK: unknown; SK: unknown });
      const ok = holds(
        table.get(key),
        op.ConditionExpression as string | undefined,
        op.ExpressionAttributeValues as Record<string, unknown>,
      );
      return ok ? undefined : "ConditionalCheckFailed";
    });
    if (codes.some(Boolean)) throw canceled(codes);
    for (const t of items) {
      if (t.Put) {
        const put = t.Put as { TableName: string; Item: Record<string, unknown> };
        if (put.TableName === "audit") audits.push(put.Item);
        else table.set(keyOf(put.Item as { PK: unknown; SK: unknown }), put.Item);
      } else if (t.Update) {
        const u = t.Update as {
          Key: { PK: unknown; SK: unknown };
          UpdateExpression: string;
          ExpressionAttributeValues: Record<string, unknown>;
        };
        if (u.UpdateExpression !== "SET publishedVersion = :v, baseVersion = :v, version = :next") {
          throw new Error(`未対応の更新: ${u.UpdateExpression}`);
        }
        const cur = table.get(keyOf(u.Key)) ?? {};
        const v = u.ExpressionAttributeValues[":v"];
        const next = u.ExpressionAttributeValues[":next"];
        table.set(keyOf(u.Key), { ...cur, publishedVersion: v, baseVersion: v, version: next });
      }
    }
    return {};
  });
});

let seq = 0;
/** テストごとに別の課題 ID（getExamVersion のキャッシュを共有しない） */
const newId = () => `ex-${++seq}`;

const EVAL = { scale: 5 as const, comment: true };

const draftOf = (examId: string, over: Partial<ExamDraftDefinition> = {}): ExamDraftDefinition => ({
  examId,
  title: "課題",
  intro: "説明",
  sections: [{ title: "見出し", questions: [{ qid: "q1", type: "text", body: "問題文" }] }],
  ...over,
});

describe("saveExamDraft", () => {
  it("新しい課題は、版の番号のない META と下書き（版 1）を作り、保存を監査ログに残す", async () => {
    const examId = newId();
    const res = await saveExamDraft(deps, {
      examId,
      definition: draftOf(examId, { sections: [{ title: "見出し", questions: [] }] }),
      version: 0,
      create: true,
      editor,
    });
    expect(res.draft).toMatchObject({ version: 1, baseVersion: 0, updatedBy: editor });
    // 問題がないなど、公開の前に直すべき点を返す（保存はできる）
    expect(res.problems).toEqual([expect.stringContaining("問題")]);
    expect(table.get(`EXAM#${examId}|META`)).toMatchObject({ type: "Exam", title: "課題" });
    expect(table.get(`EXAM#${examId}|META`)?.latestVersion).toBeUndefined();
    expect(audits).toEqual([
      expect.objectContaining({
        action: "exam.save",
        target: { type: "exam", id: examId },
        detail: { version: 1, baseVersion: 0, sections: 1, questions: 0, created: true },
        actor: { type: "admin", sub: "sub-a", name: "管理 花子" },
      }),
    ]);
  });

  it("既にある課題 ID では新しい課題を作れない", async () => {
    const examId = newId();
    const save = () =>
      saveExamDraft(deps, {
        examId,
        definition: draftOf(examId),
        version: 0,
        create: true,
        editor,
      });
    await save();
    await expect(save()).rejects.toThrow(ExamAlreadyExistsError);
  });

  it("楽観ロック：読み込んだ時点より後に保存されていたら、上書きしない", async () => {
    const examId = newId();
    await saveExamDraft(deps, {
      examId,
      definition: draftOf(examId),
      version: 0,
      create: true,
      editor,
    });
    const save = (version: number) =>
      saveExamDraft(deps, { examId, definition: draftOf(examId), version, editor });
    await expect(save(1)).resolves.toMatchObject({ draft: { version: 2 } });
    // 別の画面が版 1 を読み込んだまま保存する
    await expect(save(1)).rejects.toThrow(VersionConflictError);
    await expect(save(0)).rejects.toThrow(VersionConflictError);
    expect(audits.filter((a) => a.action === "exam.save")).toHaveLength(2);
  });

  it("全体が大きすぎる下書きは保存しない（DynamoDB の 1 アイテムの上限より手前で止める）", async () => {
    const examId = newId();
    // 各項目は上限（10 万文字）以内でも、合わせると大きすぎる
    const big = draftOf(examId, {
      intro: "あ".repeat(100_000),
      sections: [
        { title: "見出し", questions: [{ qid: "q1", type: "text", body: "あ".repeat(100_000) }] },
      ],
    });
    await expect(
      saveExamDraft(deps, { examId, definition: big, version: 0, create: true, editor }),
    ).rejects.toThrow("下書きが大きすぎます");
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("課題 ID の変更・存在しない課題・不正な形は拒否する", async () => {
    const examId = newId();
    await expect(
      saveExamDraft(deps, {
        examId,
        definition: draftOf("other"),
        version: 0,
        create: true,
        editor,
      }),
    ).rejects.toThrow(ValidationError);
    await expect(
      saveExamDraft(deps, {
        examId,
        definition: draftOf(examId),
        version: 0,
        editor,
      }),
    ).rejects.toThrow(NotFoundError);
    await saveExamDraft(deps, {
      examId,
      definition: draftOf(examId),
      version: 0,
      create: true,
      editor,
    });
    await expect(
      saveExamDraft(deps, {
        examId,
        definition: { ...draftOf(examId), extra: 1 } as unknown as ExamDraftDefinition,
        version: 1,
        editor,
      }),
    ).rejects.toThrow(ValidationError);
  });
});

describe("saveExamDraft（評価の設定）", () => {
  it("評価の設定の足りない項目は省略時の設定で補って保存し、直すべき点に数えない", async () => {
    const examId = newId();
    const res = await saveExamDraft(deps, {
      examId,
      definition: draftOf(examId, {
        sections: [
          {
            title: "見出し",
            questions: [{ qid: "q1", type: "text", body: "問題文", evaluation: { scale: 3 } }],
          },
        ],
      }),
      version: 0,
      create: true,
      editor,
    });
    expect(res.problems).toEqual([]);
    expect(res.draft.definition.sections[0]?.questions[0]?.evaluation).toEqual({
      scale: 3,
      comment: true,
    });
    expect(table.get(`EXAM#${examId}|DRAFT`)).toMatchObject({
      definition: { sections: [{ questions: [{ evaluation: { scale: 3, comment: true } }] }] },
    });
  });
});

describe("publishExamDraft", () => {
  async function created(over: Partial<ExamDraftDefinition> = {}) {
    const examId = newId();
    await saveExamDraft(deps, {
      examId,
      definition: draftOf(examId, over),
      version: 0,
      create: true,
      editor,
    });
    return examId;
  }

  it("下書きを検証して v1 として公開し、下書きに公開した版を記録する（下書きは消さない）", async () => {
    const examId = await created();
    await expect(publishExamDraft(deps, { examId, version: 1 })).resolves.toMatchObject({
      kind: "published",
      version: 1,
      draftVersion: 2,
    });
    expect(table.get(`EXAM#${examId}|META`)).toMatchObject({ latestVersion: 1 });
    expect(table.get(`EXAM#${examId}|V#000001`)).toMatchObject({
      title: "課題",
      definition: { sections: [{ questions: [{ qid: "q1", maxLength: 20_000 }] }] },
    });
    // 下書きの版も進める（公開前に読み込んだ画面の保存で、公開の記録を消さない）
    expect(table.get(`EXAM#${examId}|DRAFT`)).toMatchObject({
      version: 2,
      baseVersion: 1,
      publishedVersion: 1,
    });
    expect(audits.at(-1)).toMatchObject({
      action: "exam.publish",
      detail: { version: 1, draftVersion: 1 },
    });
  });

  it("最新版と同じ内容なら版を作らない", async () => {
    const examId = await created();
    await publishExamDraft(deps, { examId, version: 1 });
    // 同じ内容のまま保存し直して公開する（保存で publishedVersion は無くなる）
    await saveExamDraft(deps, { examId, definition: draftOf(examId), version: 2, editor });
    expect(table.get(`EXAM#${examId}|DRAFT`)?.publishedVersion).toBeUndefined();
    await expect(publishExamDraft(deps, { examId, version: 3 })).resolves.toMatchObject({
      kind: "unchanged",
      version: 1,
      draftVersion: 4,
    });
    expect(table.has(`EXAM#${examId}|V#000002`)).toBe(false);
    expect(table.get(`EXAM#${examId}|DRAFT`)).toMatchObject({ publishedVersion: 1, version: 4 });
    // 版は作らなくても、下書きを書き換えたので監査ログに残す
    expect(audits.at(-1)).toMatchObject({
      action: "exam.publish",
      detail: { version: 1, draftVersion: 3, unchanged: true },
    });
  });

  it("公開の検証を通らない下書きは公開しない（直すべき点を示す）", async () => {
    const examId = await created({
      sections: [
        {
          title: "見出し",
          questions: [{ qid: "q1", type: "choice", body: "", options: [{ id: "a", label: "A" }] }],
        },
      ],
    });
    const err = await publishExamDraft(deps, { examId, version: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toContain("1-1の本文");
    expect((err as Error).message).toContain("1-1の選択肢");
    expect(table.get(`EXAM#${examId}|META`)?.latestVersion).toBeUndefined();
  });

  it("下書きを作った後に CLI で新しい版が公開されていたら、公開しない（新しい版を上書きしない）", async () => {
    const examId = await created();
    await publishExamDraft(deps, { examId, version: 1 });
    await saveExamDraft(deps, {
      examId,
      definition: draftOf(examId, { title: "画面で編集" }),
      version: 2,
      editor,
    });
    // その後に CLI で v2 を投入する
    await publishExam(deps, {
      ...draftOf(examId, { title: "CLI で投入" }),
      sections: [
        {
          title: "見出し",
          questions: [
            { qid: "q1", type: "text", body: "問題文", maxLength: 100, evaluation: EVAL },
          ],
        },
      ],
    });
    await expect(publishExamDraft(deps, { examId, version: 3 })).rejects.toThrow(StateError);
    // 画面が「元にした版は v2」と言って保存しても、元にした版は前の下書きの値（v1）のまま
    const draft = await saveExamDraft(deps, {
      examId,
      definition: { ...draftOf(examId, { title: "画面で編集" }), baseVersion: 2 } as never,
      version: 3,
      editor,
    }).catch((e: unknown) => e);
    expect(draft).toBeInstanceOf(ValidationError);
    await saveExamDraft(deps, {
      examId,
      definition: draftOf(examId, { title: "画面で編集" }),
      version: 3,
      editor,
    });
    expect(table.get(`EXAM#${examId}|DRAFT`)).toMatchObject({ version: 4, baseVersion: 1 });
    await expect(publishExamDraft(deps, { examId, version: 4 })).rejects.toThrow(StateError);
    // 最新版から作り直したと明示したときだけ、元にした版を付け替える
    await saveExamDraft(deps, {
      examId,
      definition: draftOf(examId, { title: "最新版から作り直し" }),
      version: 4,
      rebase: true,
      editor,
    });
    expect(table.get(`EXAM#${examId}|DRAFT`)).toMatchObject({ version: 5, baseVersion: 2 });
    await expect(publishExamDraft(deps, { examId, version: 5 })).resolves.toMatchObject({
      version: 3,
    });
    expect(table.get(`EXAM#${examId}|META`)).toMatchObject({
      latestVersion: 3,
      title: "最新版から作り直し",
    });
  });

  it("公開前に読み込んだ画面が保存しようとしても、公開の記録を消さない", async () => {
    const examId = await created();
    await publishExamDraft(deps, { examId, version: 1 });
    // 公開前（下書きの版 1）に開いていた別のタブが保存する
    await expect(
      saveExamDraft(deps, { examId, definition: draftOf(examId), version: 1, editor }),
    ).rejects.toThrow(VersionConflictError);
    expect(table.get(`EXAM#${examId}|DRAFT`)).toMatchObject({
      publishedVersion: 1,
      baseVersion: 1,
    });
  });

  it("編集を始めた後に新しい版が公開されていたら、初めての保存でも古い版を元にする（公開できない）", async () => {
    const examId = newId();
    const def = {
      ...draftOf(examId),
      sections: [
        {
          title: "見出し",
          questions: [
            { qid: "q1", type: "text" as const, body: "b", maxLength: 10, evaluation: EVAL },
          ],
        },
      ],
    };
    await publishExam(deps, def);
    // 画面で v1 から編集を始めた後に、CLI で v2 を投入する
    await publishExam(deps, { ...def, title: "CLI で投入" });
    const res = await saveExamDraft(deps, {
      examId,
      definition: draftOf(examId, { title: "画面で編集" }),
      version: 0,
      startedFrom: 1,
      editor,
    });
    expect(res.draft.baseVersion).toBe(1);
    await expect(publishExamDraft(deps, { examId, version: 1 })).rejects.toThrow(StateError);
    // 今の最新版より新しい版から始めたことにはできない
    await expect(
      saveExamDraft(deps, {
        examId,
        definition: draftOf(examId),
        version: 0,
        startedFrom: 9,
        editor,
      }),
    ).rejects.toThrow("編集を始めた版が不正です");
  });

  it("既存の課題で初めて作る下書きは、今の最新版を元にする", async () => {
    const examId = newId();
    await publishExam(deps, {
      ...draftOf(examId),
      sections: [
        {
          title: "見出し",
          questions: [{ qid: "q1", type: "text", body: "b", maxLength: 10, evaluation: EVAL }],
        },
      ],
    });
    const res = await saveExamDraft(deps, {
      examId,
      definition: draftOf(examId, { title: "編集" }),
      version: 0,
      editor,
    });
    expect(res.draft).toMatchObject({ version: 1, baseVersion: 1 });
    await expect(publishExamDraft(deps, { examId, version: 1 })).resolves.toMatchObject({
      version: 2,
    });
  });

  it("公開済みの下書きを、そのままもう一度公開しても、何も書かない", async () => {
    const examId = await created();
    await publishExamDraft(deps, { examId, version: 1 });
    const writes = ddbMock.commandCalls(TransactWriteCommand).length;
    const auditCount = audits.length;
    await expect(publishExamDraft(deps, { examId, version: 2 })).resolves.toMatchObject({
      kind: "unchanged",
      version: 1,
      draftVersion: 2,
    });
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(writes);
    expect(audits).toHaveLength(auditCount);
  });

  it("公開の途中で別の版が公開されたら（読み込んだ最新版が古い）、公開しない", async () => {
    const examId = await created();
    await publishExamDraft(deps, { examId, version: 1 });
    await saveExamDraft(deps, {
      examId,
      definition: draftOf(examId, { title: "画面で変えた題名" }),
      version: 2,
      editor,
    });
    // 公開の処理が META（v1）を読んだ直後に、CLI が v2 を公開した状態を作る
    const stale = { ...table.get(`EXAM#${examId}|META`) };
    await publishExam(deps, parseExamDefinition({ ...draftOf(examId), title: "CLI の v2" }));
    let served = false;
    ddbMock.on(GetCommand).callsFake((i) => {
      if (!served && keyOf(i.Key) === `EXAM#${examId}|META`) {
        served = true;
        return { Item: stale };
      }
      return { Item: table.get(keyOf(i.Key)) };
    });
    await expect(publishExamDraft(deps, { examId, version: 3 })).rejects.toThrow(
      "公開の途中で、別の版が公開されました",
    );
    // 版は v1 と、CLI の v2 だけ（画面の下書きで v2 を書き換えていない）
    const versions = [...table.keys()].filter((k) => k.startsWith(`EXAM#${examId}|V#`)).sort();
    expect(versions).toEqual([`EXAM#${examId}|V#000001`, `EXAM#${examId}|V#000002`]);
    expect(table.get(`EXAM#${examId}|V#000002`)).toMatchObject({ title: "CLI の v2" });
  });

  it("読み込んだ後に下書きが保存し直されていたら、公開しない", async () => {
    const examId = await created();
    await expect(publishExamDraft(deps, { examId, version: 2 })).rejects.toThrow(
      VersionConflictError,
    );
    await expect(publishExamDraft(deps, { examId: newId(), version: 1 })).rejects.toThrow(
      NotFoundError,
    );
  });

  it("CLI の exam:publish は、画面で作った未公開の課題にも v1 を作れる", async () => {
    const examId = await created();
    await expect(
      publishExam(deps, {
        ...draftOf(examId),
        sections: [
          {
            title: "見出し",
            questions: [{ qid: "q1", type: "text", body: "b", maxLength: 10, evaluation: EVAL }],
          },
        ],
      }),
    ).resolves.toMatchObject({ version: 1 });
    // 画面の下書き（v0 を元にしたもの）は、もう公開できない
    await expect(publishExamDraft(deps, { examId, version: 1 })).rejects.toThrow(StateError);
  });
});

describe("未公開の課題", () => {
  it("受験を発行できない", async () => {
    const examId = newId();
    await saveExamDraft(deps, {
      examId,
      definition: draftOf(examId),
      version: 0,
      create: true,
      editor,
    });
    table.set("USER#c1|PROFILE", {
      PK: "USER#c1",
      SK: "PROFILE",
      sub: "c1",
      email: "c@example.com",
      name: "候補",
      roles: ["candidate"],
      disabled: false,
    });
    ddbMock
      .on(QueryCommand, { IndexName: "GSI1" })
      .resolves({ Items: [table.get("USER#c1|PROFILE") as Record<string, unknown>] });
    await expect(
      issueAttempt(deps, { email: "c@example.com", examId, deadline: "2026-12-10" }),
    ).rejects.toThrow("まだ公開していない課題です");
  });

  it("一覧・詳細に、未公開の課題と下書きを出す", async () => {
    const examId = newId();
    await saveExamDraft(deps, {
      examId,
      definition: draftOf(examId, { title: "下書きの題名" }),
      version: 0,
      create: true,
      editor,
    });
    const list = await listExamsWithDrafts(deps);
    const mine = list.find((e) => e.examId === examId);
    expect(mine?.latestVersion).toBeUndefined();
    expect(mine?.draft).toMatchObject({ version: 1, title: "下書きの題名", baseVersion: 0 });

    await publishExamDraft(deps, { examId, version: 1 });
    const view = await getExamForEdit(deps, examId);
    expect(view.exam.latestVersion).toBe(1);
    expect(view.latest?.title).toBe("下書きの題名");
    expect(view.draft).toMatchObject({
      version: 2,
      baseVersion: 1,
      publishedVersion: 1,
      problems: [],
    });
    expect(view.versions).toEqual([{ version: 1, title: "下書きの題名", publishedAt: NOW }]);
    await expect(getExamForEdit(deps, newId())).rejects.toThrow(NotFoundError);
  });
});

describe("Step 10 より前の課題（rubric あり・評価の設定なし。docs/design.md §15.9）", () => {
  /** 古い形の版（v1）と下書きを、テーブルに直接置く */
  function seedOld(examId: string) {
    const old = {
      examId,
      title: "古い課題",
      intro: "説明",
      questions: [
        {
          qid: "q1",
          type: "text",
          body: "問題文",
          maxLength: 100,
          rubric: { body: "基準", points: 10 },
        },
      ],
    };
    table.set(`EXAM#${examId}|META`, {
      PK: `EXAM#${examId}`,
      SK: "META",
      type: "Exam",
      examId,
      title: "古い課題",
      latestVersion: 1,
      updatedAt: NOW,
    });
    table.set(`EXAM#${examId}|V#000001`, {
      PK: `EXAM#${examId}`,
      SK: "V#000001",
      version: 1,
      title: "古い課題",
      definition: old,
      publishedAt: NOW,
    });
    table.set(`EXAM#${examId}|DRAFT`, {
      PK: `EXAM#${examId}`,
      SK: "DRAFT",
      type: "ExamDraft",
      examId,
      definition: { ...old, title: "古い課題（編集中）" },
      version: 1,
      baseVersion: 1,
      updatedAt: NOW,
      updatedBy: editor,
    });
  }

  it("編集の画面には、rubric を除き、省略時の評価の設定を入れて返す", async () => {
    const examId = newId();
    seedOld(examId);
    const view = await getExamForEdit(deps, examId);
    for (const q of [
      view.latest?.sections[0]?.questions[0],
      view.draft?.definition.sections[0]?.questions[0],
    ]) {
      expect(q).toMatchObject({ qid: "q1", evaluation: { scale: 5, comment: true } });
      expect(q).not.toHaveProperty("rubric");
    }
    expect(view.draft?.problems).toEqual([]);
  });

  // 下書きと最新版で rubric だけが違っても、今の形では同じ内容なので、版は作らない（unchanged）。
  // ここでは題名を変えた下書きを公開する
  it("古い下書きのまま公開でき、公開した版は rubric を持たない", async () => {
    const examId = newId();
    seedOld(examId);
    await expect(publishExamDraft(deps, { examId, version: 1 })).resolves.toMatchObject({
      kind: "published",
      version: 2,
    });
    const v2 = table.get(`EXAM#${examId}|V#000002`)?.definition as ExamDraftDefinition;
    expect(v2.sections[0]?.questions[0]).toMatchObject({ evaluation: { scale: 5, comment: true } });
    expect(v2.sections[0]?.questions[0]).not.toHaveProperty("rubric");
    expect(v2.sections[0]?.title).toBe("問題");
  });
});

describe("examProblems", () => {
  it("直すべき点を日本語で、場所（セクション・「1-1」の番号・選択肢）を添えて返す", () => {
    const problems = examProblems({
      examId: "x",
      title: "",
      intro: "",
      sections: [
        { title: "", questions: [{ qid: "q1", type: "text", body: "ok" }] },
        {
          title: "応用",
          questions: [{ qid: "q1", type: "choice", body: "", options: [{ id: "a", label: "" }] }],
        },
        { title: "空", questions: [] },
      ],
    });
    expect(problems).toContain("題名: 小さすぎる値: stringは1文字以上である必要があります");
    expect(problems.some((p) => p.startsWith("セクション 1の見出し"))).toBe(true);
    expect(problems.some((p) => p.startsWith("2-1の本文"))).toBe(true);
    expect(problems.some((p) => p.startsWith("2-1の選択肢 1の表示"))).toBe(true);
    expect(problems.some((p) => p.startsWith("セクション 3の問題"))).toBe(true);
    // qid はセクションをまたいで重ならない
    expect(problems.some((p) => p.includes("qid が重複"))).toBe(true);
    // セクションが 0 個も、公開の前に直すべき点として返す（下書きとしては保存できる）
    expect(
      examProblems({ ...draftOf("x"), sections: [] }).some((p) => p.startsWith("セクション")),
    ).toBe(true);
    expect(examProblems(draftOf("x"))).toEqual([]);
  });
});
