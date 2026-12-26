import { randomUUID } from "node:crypto";
import { DeleteCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { auditMonth } from "@provenix/core";
import type { Context } from "./context.js";

/**
 * E2E の後片付け専用。テストで管理画面から作った課題（META・下書き・版）を削除する。
 * 管理者 API には課題を消す手段がない（DeleteItem を与えていない）ため、IAM（スーパー管理者）で消す。
 * 監査ログは消さない。誤って本番の課題を消さないよう、dev の e2e-exam- で始まる課題に限る
 */
export async function deleteE2eExam(ctx: Context, examId: string): Promise<number> {
  if (ctx.env !== "dev") throw new Error("dev 以外では削除できません");
  if (!/^e2e-exam-[a-z0-9-]+$/.test(examId)) {
    throw new Error(`E2E のテストで作った課題ではありません: ${examId}`);
  }
  const pk = `EXAM#${examId}`;
  let deleted = 0;
  let startKey: Record<string, unknown> | undefined;
  do {
    const res = await ctx.deps.ddb.send(
      new QueryCommand({
        TableName: ctx.deps.tableName,
        KeyConditionExpression: "PK = :pk",
        ProjectionExpression: "PK, SK",
        ExpressionAttributeValues: { ":pk": pk },
        ExclusiveStartKey: startKey,
      }),
    );
    for (const item of res.Items ?? []) {
      await ctx.deps.ddb.send(
        new DeleteCommand({ TableName: ctx.deps.tableName, Key: { PK: item.PK, SK: item.SK } }),
      );
      deleted++;
    }
    startKey = res.LastEvaluatedKey;
  } while (startKey);
  return deleted;
}

/** E2E で書いた監査ログの目印（detail.e2e）。この値の記録だけを消す */
const E2E_AUDIT_MARK = "e2e-started-audit";

/** E2E で書く監査ログの記録の場所（キーと月）。書く前に決め、書いた結果が分からなくても消せるようにする */
export interface E2eAuditRef {
  PK: string;
  SK: string;
  /** 記録の月（JST の yyyymm）。画面で表示する月 */
  month: string;
  at: string;
}

/** putE2eStartedAudit で書く記録の場所を決める（本物の記録と同じ形の id・月） */
export function newE2eAuditRef(now: Date = new Date()): E2eAuditRef {
  const at = now.toISOString();
  const month = auditMonth(now);
  const id = `${at}#${randomUUID()}`;
  return { PK: `AUDIT#${month}`, SK: id, month, at };
}

/**
 * E2E 専用。画面の「結果不明」（STARTED のまま残った記録）を確かめるため、dev に限り目印を付けた
 * STARTED の記録を 1 件書く。本物の操作では、記録の途中で止まったときにしかできないため。
 * 終了時に deleteE2eAudit で消す（本物の監査ログは消さない）
 */
export async function putE2eStartedAudit(
  ctx: Context,
  ref: E2eAuditRef,
  targetId: string,
): Promise<void> {
  if (ctx.env !== "dev") throw new Error("dev 以外では書けません");
  await ctx.deps.ddb.send(
    new PutCommand({
      TableName: ctx.deps.auditTableName,
      // 本物の記録（core の toItem）と同じ属性にする（一覧は id・month を読む）
      Item: {
        PK: ref.PK,
        SK: ref.SK,
        type: "Audit",
        id: ref.SK,
        month: ref.month,
        at: ref.at,
        actor: ctx.deps.actor,
        action: "user.disable",
        target: { type: "user", id: targetId },
        detail: { e2e: E2E_AUDIT_MARK },
        status: "STARTED",
      },
      ConditionExpression: "attribute_not_exists(PK)",
    }),
  );
}

/**
 * putE2eStartedAudit で書いた記録だけを消す（目印が無ければ消さない）。
 * 書けていなかった（記録が無い）ときは何もしない
 */
export async function deleteE2eAudit(ctx: Context, ref: E2eAuditRef): Promise<void> {
  if (ctx.env !== "dev") throw new Error("dev 以外では削除できません");
  await ctx.deps.ddb.send(
    new DeleteCommand({
      TableName: ctx.deps.auditTableName,
      Key: { PK: ref.PK, SK: ref.SK },
      ConditionExpression: "attribute_not_exists(PK) OR detail.e2e = :mark",
      ExpressionAttributeValues: { ":mark": E2E_AUDIT_MARK },
    }),
  );
}
