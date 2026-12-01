import { QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  type AnswerContent,
  type AssignmentStatus,
  type ExamDefinition,
  GRADABLE_STATUSES,
  type GradeItem,
  type GraderAssignmentSummary,
  type GraderAttemptListItem,
  unevaluatedQuestions,
} from "@haccoli/shared";
import { listGradableAttemptPage } from "./admin-attempts.js";
import {
  type AnswerRecord,
  type AssignmentRecord,
  type AttemptBundle,
  type AttemptRecord,
  effectiveStatus,
  type GradeRecord,
  getAttemptBundle,
  getAttemptExam,
  getAttemptMeta,
  isConditionFailure,
  toAssignment,
  transactionFailureCodes,
} from "./attempts.js";
import { type AuditDeps, auditPut } from "./audit.js";
import { NotFoundError, StateError, ValidationError, VersionConflictError } from "./errors.js";
import type { DataDeps } from "./exams.js";
import { GSI1, keys } from "./keys.js";
import type { Page } from "./paging.js";
import { findUserByEmail, type UserProfile } from "./users.js";

const nowOf = (deps: DataDeps) => deps.now?.() ?? new Date();
const notFound = () => new NotFoundError("受験が見つかりません");

// ---- 管理者（CLI） ----

/**
 * 受験に採点者を割り当てる（docs/design.md §8 attempt:assign）。複数可。
 * EXPIRED / CANCELED は不可。採点完了（GRADED）の受験に追加した場合は GRADING に戻す。
 * 既に割り当て済みの採点者は skipped として返す。
 */
export async function assignGraders(
  deps: DataDeps & AuditDeps,
  input: { attemptId: string; graderEmails: string[] },
): Promise<{ assigned: UserProfile[]; skipped: UserProfile[]; attempt: AttemptRecord }> {
  const graders: UserProfile[] = [];
  for (const email of input.graderEmails) {
    const user = await findUserByEmail(deps, email);
    if (!user) throw new NotFoundError(`登録されていないメールアドレスです: ${email}`);
    if (!user.roles.includes("grader"))
      throw new ValidationError(`採点者ではありません: ${user.email}`);
    if (user.disabled) throw new ValidationError(`無効化された採点者です: ${user.email}`);
    if (!graders.some((g) => g.sub === user.sub)) graders.push(user);
  }

  const bundle = await getAttemptBundle(deps, input.attemptId);
  if (!bundle) throw notFound();
  const now = nowOf(deps);
  const status = effectiveStatus(bundle.attempt, now);
  if (status === "EXPIRED" || status === "CANCELED") {
    throw new StateError("INVALID", `${status} の受験には採点者を割り当てられません`);
  }

  // 書き込みの条件に使う、保存されている状態と割り当て数（同時実行の検出用）
  let storedStatus = bundle.attempt.status;
  let assignmentCount = bundle.assignments.length;
  let assignedSubs = new Set(bundle.assignments.map((a) => a.graderSub));
  const assigned: UserProfile[] = [];
  const skipped: UserProfile[] = [];
  for (const grader of graders) {
    if (assignedSubs.has(grader.sub)) {
      skipped.push(grader);
      continue;
    }
    const assignedAt = now.toISOString();
    const toGrading = storedStatus === "GRADED";
    // 割り当て数を受験メタに持たせ、確定時の GRADED 化の条件にする（finalizeGrade）。
    // 割り当て数を持たない既存データは、今の件数で初期化する
    const attemptUpdate = {
      Update: {
        TableName: deps.tableName,
        Key: keys.attemptMeta(input.attemptId),
        UpdateExpression: toGrading
          ? "SET #s = :next, GSI2PK = :gsi2pk, assignmentCount = :count"
          : "SET assignmentCount = :count",
        ConditionExpression:
          "#s = :cur AND (attribute_not_exists(assignmentCount) OR assignmentCount = :prev)",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":cur": storedStatus,
          ":prev": assignmentCount,
          ":count": assignmentCount + 1,
          ...(toGrading
            ? {
                ":next": "GRADING",
                ":gsi2pk": keys.attemptsByStatus("GRADING", "").GSI2PK,
              }
            : {}),
        },
      },
    };
    try {
      await deps.ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: deps.tableName,
                Item: {
                  ...keys.assignment(input.attemptId, grader.sub),
                  ...keys.assignmentsByGrader(grader.sub, assignedAt),
                  type: "Assignment",
                  attemptId: input.attemptId,
                  graderSub: grader.sub,
                  graderName: grader.name,
                  // 一覧表示用に非正規化（email は持たない）
                  candidateName: bundle.attempt.candidateName,
                  examTitle: bundle.attempt.examTitle,
                  assignedAt,
                  status: "ASSIGNED" satisfies AssignmentStatus,
                },
                ConditionExpression: "attribute_not_exists(PK)",
              },
            },
            attemptUpdate,
            auditPut(deps, {
              action: "attempt.assign",
              target: { type: "attempt", id: input.attemptId },
              detail: { graderSub: grader.sub, ...(toGrading ? { statusAfter: "GRADING" } : {}) },
            }),
          ],
        }),
      );
      assigned.push(grader);
      assignmentCount += 1;
      if (toGrading) storedStatus = "GRADING";
    } catch (e) {
      const reasons = transactionFailureCodes(e);
      if (reasons?.[0] === "ConditionalCheckFailed") {
        // 別の操作で同じ採点者が先に割り当てられた。その操作で状態と割り当て数も変わっているので、
        // 読み直してから残りの採点者を割り当てる（読み直さないと、残りが割り当て数の条件で失敗する）
        skipped.push(grader);
        const latest = await getAttemptBundle(deps, input.attemptId);
        if (!latest) throw notFound();
        const latestStatus = effectiveStatus(latest.attempt, nowOf(deps));
        if (latestStatus === "EXPIRED" || latestStatus === "CANCELED") {
          throw new StateError("INVALID", `${latestStatus} の受験には採点者を割り当てられません`);
        }
        storedStatus = latest.attempt.status;
        assignmentCount = latest.assignments.length;
        assignedSubs = new Set(latest.assignments.map((a) => a.graderSub));
        continue;
      }
      if (reasons?.[1] === "ConditionalCheckFailed") {
        throw new StateError("INVALID", "受験の状態が変わりました。もう一度実行してください");
      }
      throw e;
    }
  }
  const attempt = (await getAttemptMeta(deps, input.attemptId)) ?? bundle.attempt;
  return { assigned, skipped, attempt };
}

// ---- 採点者（API） ----

/** 自分の担当一覧。提出済み以降の受験のみ（docs/design.md §2） */
export async function listAssignmentsForGrader(
  deps: DataDeps,
  graderSub: string,
): Promise<GraderAssignmentSummary[]> {
  const items: Record<string, unknown>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const res = await deps.ddb.send(
      new QueryCommand({
        TableName: deps.tableName,
        IndexName: GSI1,
        KeyConditionExpression: "GSI1PK = :pk AND begins_with(GSI1SK, :sk)",
        ExpressionAttributeValues: {
          ":pk": keys.assignmentsByGrader(graderSub, "").GSI1PK,
          ":sk": "ASSIGN#",
        },
        ScanIndexForward: false,
        ExclusiveStartKey: startKey,
      }),
    );
    items.push(...(res.Items ?? []));
    startKey = res.LastEvaluatedKey;
  } while (startKey);

  // 受験の状態を確認するため、受験メタを並列に読む（順番に読むと件数に比例して遅くなる）
  const own = items.filter((item) => item.graderSub === graderSub);
  const attempts = await Promise.all(
    own.map((item) => getAttemptMeta(deps, String(item.attemptId))),
  );
  const summaries: GraderAssignmentSummary[] = [];
  own.forEach((item, i) => {
    const attempt = attempts[i];
    if (!attempt || !GRADABLE_STATUSES.includes(attempt.status)) return;
    const assignment = toAssignment(item);
    summaries.push({
      attemptId: attempt.attemptId,
      examTitle: attempt.examTitle,
      candidateName: attempt.candidateName,
      ...(attempt.submittedAt ? { submittedAt: attempt.submittedAt } : {}),
      assignedAt: assignment.assignedAt,
      assignmentStatus: assignment.status,
    });
  });
  return summaries;
}

/** ほかの採点者の評価。確定した評価だけを含める（docs/design.md §15.4） */
export interface OtherEvaluationView {
  graderSub: string;
  graderName: string;
  status: AssignmentStatus;
  /** 確定したときだけ */
  grade?: GradeRecord;
}

export interface GraderView {
  attempt: AttemptRecord;
  exam: ExamDefinition;
  answers: AnswerRecord[];
  /** 自分の割り当て（割り当てられていなければ無い。見るだけ） */
  assignment?: AssignmentRecord;
  grade?: GradeRecord;
  /** ほかの採点者（割り当ての順） */
  others: OtherEvaluationView[];
}

/**
 * 採点者が受験を閲覧する（docs/design.md §15.4）。提出済み以降の受験なら、割り当てが無くても見られる。
 * それ以外の受験は存在を区別せず NotFound（IDOR 対策）。
 * ほかの採点者の評価は、確定したものだけを含め、確定していない採点者は氏名と状態だけにする
 */
export async function getGraderView(
  deps: DataDeps,
  attemptId: string,
  graderSub: string,
): Promise<GraderView> {
  const bundle: AttemptBundle | undefined = await getAttemptBundle(deps, attemptId);
  if (!bundle || !GRADABLE_STATUSES.includes(bundle.attempt.status)) throw notFound();
  const assignment = bundle.assignments.find((a) => a.graderSub === graderSub);
  const exam = await getAttemptExam(deps, bundle.attempt);
  const grade = assignment ? bundle.grades.find((g) => g.graderSub === graderSub) : undefined;
  const others = bundle.assignments
    .filter((a) => a.graderSub !== graderSub)
    .map((a): OtherEvaluationView => {
      const g = bundle.grades.find((x) => x.graderSub === a.graderSub);
      // 確定は割り当て（DONE）と評価（finalizedAt）の両方で確かめる（下書きを見せない）
      const finalized = a.status === "DONE" && g?.finalizedAt !== undefined;
      return {
        graderSub: a.graderSub,
        graderName: a.graderName,
        status: a.status,
        ...(finalized && g ? { grade: g } : {}),
      };
    });
  return {
    attempt: bundle.attempt,
    exam,
    answers: bundle.answers,
    ...(assignment ? { assignment } : {}),
    ...(grade ? { grade } : {}),
    others,
  };
}

/**
 * 採点者の受験の一覧（docs/design.md §15.5）。提出済み以降のすべての受験に、自分の割り当ての状態を添える。
 * 自分の割り当ては、担当一覧と同じく GSI1 を読んで突き合わせる
 */
export async function listAttemptsForGrader(
  deps: DataDeps,
  graderSub: string,
  opts: { status?: AttemptRecord["status"]; limit?: number; cursor?: string },
): Promise<Page<GraderAttemptListItem>> {
  // 状態の指定が誤っていれば、何も読まずに断る
  if (opts.status && !GRADABLE_STATUSES.includes(opts.status)) {
    throw new ValidationError("採点者が見られない状態です");
  }
  const [page, mine] = await Promise.all([
    listGradableAttemptPage(deps, opts),
    assignmentStatusesOf(deps, graderSub),
  ]);
  return {
    items: page.items.map((a) => {
      const status = mine.get(a.attemptId);
      // 候補者の email・sub は返さない（氏名のみ。§6.1）
      return {
        attemptId: a.attemptId,
        examTitle: a.examTitle,
        candidateName: a.candidateName,
        status: a.status,
        ...(a.submittedAt ? { submittedAt: a.submittedAt } : {}),
        ...(status ? { assignmentStatus: status } : {}),
      };
    }),
    ...(page.cursor ? { cursor: page.cursor } : {}),
  };
}

/** 採点者の割り当て（受験 ID → 割り当ての状態） */
async function assignmentStatusesOf(
  deps: DataDeps,
  graderSub: string,
): Promise<Map<string, AssignmentStatus>> {
  const result = new Map<string, AssignmentStatus>();
  let startKey: Record<string, unknown> | undefined;
  do {
    const res = await deps.ddb.send(
      new QueryCommand({
        TableName: deps.tableName,
        IndexName: GSI1,
        KeyConditionExpression: "GSI1PK = :pk AND begins_with(GSI1SK, :sk)",
        ExpressionAttributeValues: {
          ":pk": keys.assignmentsByGrader(graderSub, "").GSI1PK,
          ":sk": "ASSIGN#",
        },
        ExclusiveStartKey: startKey,
      }),
    );
    for (const item of res.Items ?? []) {
      // 索引は結果整合のため、別の採点者のアイテムが返っても使わない
      if (item.graderSub === graderSub) {
        result.set(String(item.attemptId), toAssignment(item).status);
      }
    }
    startKey = res.LastEvaluatedKey;
  } while (startKey);
  return result;
}

/** 評価できるのは割り当てられた採点者だけ（割り当てが無ければ見るだけ。§15.3） */
function assignmentOf(view: GraderView): AssignmentRecord {
  if (!view.assignment) {
    throw new StateError("INVALID", "割り当てられていない受験は評価できません");
  }
  return view.assignment;
}

/**
 * 評価を検証する（docs/design.md §15.3）。存在しない問題、その問題の段階（1〜scale）の範囲外の評価、
 * コメント欄の無い問題へのコメントは不可
 */
export function validateGradeItems(
  exam: ExamDefinition,
  items: Record<string, GradeItem>,
): Record<string, GradeItem> {
  const result: Record<string, GradeItem> = {};
  for (const [qid, item] of Object.entries(items)) {
    const q = exam.questions.find((x) => x.qid === qid);
    if (!q) throw new ValidationError(`存在しない問題です: ${qid}`);
    const { scale, comment } = q.evaluation;
    if (
      item.level !== undefined &&
      (!Number.isInteger(item.level) || item.level < 1 || item.level > scale)
    ) {
      throw new ValidationError(`${qid} の評価は 1〜${scale} で指定してください`);
    }
    if (item.comment && !comment) {
      throw new ValidationError(`${qid} にはコメント欄がありません`);
    }
    const normalized: GradeItem = {};
    if (item.level !== undefined) normalized.level = item.level;
    if (item.comment) normalized.comment = item.comment;
    result[qid] = normalized;
  }
  return result;
}

/** 採点の下書き保存。確定後は変更不可。初回保存で受験を GRADING にする（§6.3） */
export async function saveGrade(
  deps: DataDeps,
  input: {
    attemptId: string;
    graderSub: string;
    items: Record<string, GradeItem>;
    overallComment: string;
    version: number;
  },
): Promise<{ version: number; updatedAt: string }> {
  const view = await getGraderView(deps, input.attemptId, input.graderSub);
  if (assignmentOf(view).status === "DONE") throw finalized();
  const items = validateGradeItems(view.exam, input.items);
  const now = nowOf(deps).toISOString();
  const version = input.version + 1;
  try {
    await deps.ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: deps.tableName,
              Key: keys.assignment(input.attemptId, input.graderSub),
              UpdateExpression: "SET #s = :draft",
              ConditionExpression: "attribute_exists(PK) AND #s <> :done",
              ExpressionAttributeNames: { "#s": "status" },
              ExpressionAttributeValues: { ":draft": "DRAFT", ":done": "DONE" },
            },
          },
          {
            Put: {
              TableName: deps.tableName,
              Item: {
                ...keys.grade(input.attemptId, input.graderSub),
                type: "Grade",
                attemptId: input.attemptId,
                graderSub: input.graderSub,
                items,
                overallComment: input.overallComment,
                version,
                updatedAt: now,
              },
              ConditionExpression:
                input.version === 0 ? "attribute_not_exists(PK)" : "version = :expected",
              ...(input.version === 0
                ? {}
                : { ExpressionAttributeValues: { ":expected": input.version } }),
            },
          },
          {
            Update: {
              TableName: deps.tableName,
              Key: keys.attemptMeta(input.attemptId),
              UpdateExpression: "SET #s = :grading, GSI2PK = :gsi2pk",
              ConditionExpression: "#s IN (:submitted, :grading)",
              ExpressionAttributeNames: { "#s": "status" },
              ExpressionAttributeValues: {
                ":submitted": "SUBMITTED",
                ":grading": "GRADING",
                ":gsi2pk": keys.attemptsByStatus("GRADING", "").GSI2PK,
              },
            },
          },
        ],
      }),
    );
  } catch (e) {
    const reasons = transactionFailureCodes(e);
    if (!reasons) throw e;
    if (reasons[0] === "ConditionalCheckFailed") throw finalized();
    if (reasons[1] === "ConditionalCheckFailed") throw new VersionConflictError();
    if (reasons[2] === "ConditionalCheckFailed") {
      throw new StateError("INVALID", "受験の状態が変わりました。再読み込みしてください");
    }
    throw e;
  }
  return { version, updatedAt: now };
}

/**
 * 採点を確定する。確定後は変更できない。割り当てられた全採点者が確定したら受験を GRADED にする。
 */
export async function finalizeGrade(
  deps: DataDeps,
  input: { attemptId: string; graderSub: string; version: number },
): Promise<{ finalizedAt: string; attemptStatus: AttemptRecord["status"] }> {
  const view = await getGraderView(deps, input.attemptId, input.graderSub);
  if (assignmentOf(view).status === "DONE") throw finalized();
  if (!view.grade) throw new ValidationError("採点を保存してから確定してください");
  // 確かめるのは、確定する版の評価（画面で見ていた版と違えば、確定の条件でも失敗する）
  if (view.grade.version !== input.version) throw new VersionConflictError();
  const missing = unevaluatedQuestions(view.exam.questions, view.grade.items);
  if (missing.length > 0) {
    throw new ValidationError(`評価していない問題があります: ${missing.join(", ")}`);
  }
  const now = nowOf(deps).toISOString();
  try {
    await deps.ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: deps.tableName,
              Key: keys.assignment(input.attemptId, input.graderSub),
              UpdateExpression: "SET #s = :done, finalizedAt = :now",
              ConditionExpression: "attribute_exists(PK) AND #s <> :done",
              ExpressionAttributeNames: { "#s": "status" },
              ExpressionAttributeValues: { ":done": "DONE", ":now": now },
            },
          },
          {
            Update: {
              TableName: deps.tableName,
              Key: keys.grade(input.attemptId, input.graderSub),
              UpdateExpression: "SET finalizedAt = :now",
              // 確定するのは画面で見ていた版（保存後に別の画面で変更されていない）
              ConditionExpression: "version = :expected",
              ExpressionAttributeValues: { ":now": now, ":expected": input.version },
            },
          },
        ],
      }),
    );
  } catch (e) {
    const reasons = transactionFailureCodes(e);
    if (!reasons) throw e;
    if (reasons[0] === "ConditionalCheckFailed") throw finalized();
    if (reasons[1] === "ConditionalCheckFailed") throw new VersionConflictError();
    throw e;
  }

  // 全員確定したら GRADED。同時に確定した場合も、後から確定した側が全員分を確認できる。
  // 読み込んだ後に採点者が追加されていたら GRADED にしない（割り当て数を条件にする）
  const bundle = await getAttemptBundle(deps, input.attemptId);
  let attemptStatus = bundle?.attempt.status ?? view.attempt.status;
  if (
    bundle &&
    bundle.assignments.length > 0 &&
    bundle.assignments.every((a) => a.status === "DONE")
  ) {
    try {
      await deps.ddb.send(
        new UpdateCommand({
          TableName: deps.tableName,
          Key: keys.attemptMeta(input.attemptId),
          UpdateExpression: "SET #s = :graded, gradedAt = :now, GSI2PK = :gsi2pk",
          ConditionExpression:
            "#s = :grading AND (attribute_not_exists(assignmentCount) OR assignmentCount = :count)",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: {
            ":graded": "GRADED",
            ":grading": "GRADING",
            ":count": bundle.assignments.length,
            ":now": now,
            ":gsi2pk": keys.attemptsByStatus("GRADED", "").GSI2PK,
          },
        }),
      );
      attemptStatus = "GRADED";
    } catch (e) {
      if (!isConditionFailure(e)) throw e;
    }
  }
  return { finalizedAt: now, attemptStatus };
}

/** 提出ファイルのダウンロード用 URL（割り当て確認後に発行。§6.2） */
export async function createGraderDownloadUrl(
  deps: DataDeps,
  input: { attemptId: string; graderSub: string; qid: string },
): Promise<string> {
  if (!deps.files) throw new Error("FileStore が設定されていません");
  const view = await getGraderView(deps, input.attemptId, input.graderSub);
  const content = view.answers.find((a) => a.qid === input.qid)?.content as
    | (AnswerContent & { fileKey?: string; fileName?: string })
    | undefined;
  if (!content?.fileKey) throw new NotFoundError("提出ファイルがありません");
  return deps.files.createDownloadUrl(content.fileKey, content.fileName ?? "submission.zip");
}

const finalized = () => new StateError("ALREADY_FINALIZED", "採点は確定済みのため変更できません");
