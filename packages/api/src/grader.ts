import {
  createGraderDownloadUrl,
  finalizeGrade,
  getGraderView,
  listAssignmentsForGrader,
  listAttemptsForGrader,
  saveGrade,
} from "@provenix/core";
import {
  type AttemptStatus,
  type DownloadUrlResponse,
  GRADABLE_STATUSES,
  type GraderAssignmentSummary,
  type GraderAttemptDetail,
  type GraderAttemptListResponse,
  type SaveGradeResponse,
} from "@provenix/shared";
import { finalizeGradeRequestSchema, saveGradeRequestSchema } from "@provenix/shared/schemas";
import { Hono } from "hono";
import type { AppEnv } from "./auth.js";
import type { ApiDeps } from "./deps.js";
import { invalidRequest } from "./errors.js";
import { limitOf } from "./query.js";

/**
 * 採点者 API（docs/design.md §7.3・§15.5）。/api/grader/* に requireRole("grader") 済みでマウントする。
 * リソース単位の認可は core が行う：閲覧は提出済み以降のすべての受験、評価の保存・確定は自分に割り当てられた受験のみ。
 * レスポンスに候補者の email・sub を含めない（氏名のみ）。
 */
export function graderRoutes(deps: ApiDeps) {
  const app = new Hono<AppEnv>();
  app.get("/assignments", async (c) => {
    return c.json<GraderAssignmentSummary[]>(
      await listAssignmentsForGrader(deps, c.get("user").sub),
    );
  });

  /** 提出済み以降のすべての受験（§15.5）。status は提出済み・採点中・採点完了のどれか */
  app.get("/attempts", async (c) => {
    const status = c.req.query("status");
    if (status !== undefined && !GRADABLE_STATUSES.includes(status as AttemptStatus)) {
      throw invalidRequest();
    }
    const page = await listAttemptsForGrader(deps, c.get("user").sub, {
      ...(status ? { status: status as AttemptStatus } : {}),
      limit: limitOf(c.req.query("limit")),
      cursor: c.req.query("cursor"),
    });
    return c.json<GraderAttemptListResponse>(page);
  });

  app.get("/attempts/:attemptId", async (c) => {
    const v = await getGraderView(deps, c.req.param("attemptId"), c.get("user").sub);
    return c.json<GraderAttemptDetail>({
      attemptId: v.attempt.attemptId,
      examTitle: v.attempt.examTitle,
      candidateName: v.attempt.candidateName,
      ...(v.attempt.submittedAt ? { submittedAt: v.attempt.submittedAt } : {}),
      ...(v.assignment ? { assignmentStatus: v.assignment.status } : {}),
      intro: v.exam.intro,
      sections: v.exam.sections,
      answers: Object.fromEntries(
        v.answers.map((a) => [a.qid, { content: a.content, updatedAt: a.updatedAt }]),
      ),
      grade: {
        items: v.grade?.items ?? {},
        ...(v.grade?.legacy ? { legacy: true } : {}),
        overallComment: v.grade?.overallComment ?? "",
        version: v.grade?.version ?? 0,
        ...(v.grade?.updatedAt ? { updatedAt: v.grade.updatedAt } : {}),
        ...(v.grade?.finalizedAt ? { finalizedAt: v.grade.finalizedAt } : {}),
      },
      // ほかの採点者は氏名と状態、確定した評価だけ（sub・下書きは返さない。§15.4）
      others: v.others.map((o) => ({
        graderName: o.graderName,
        status: o.status,
        ...(o.grade
          ? {
              grade: {
                items: o.grade.items,
                ...(o.grade.legacy ? { legacy: true } : {}),
                overallComment: o.grade.overallComment,
                ...(o.grade.finalizedAt ? { finalizedAt: o.grade.finalizedAt } : {}),
              },
            }
          : {}),
      })),
    });
  });

  app.post("/attempts/:attemptId/answers/:qid/download-url", async (c) => {
    const url = await createGraderDownloadUrl(deps, {
      attemptId: c.req.param("attemptId"),
      graderSub: c.get("user").sub,
      qid: c.req.param("qid"),
    });
    return c.json<DownloadUrlResponse>({ url });
  });

  app.put("/attempts/:attemptId/grade", async (c) => {
    const body = saveGradeRequestSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) throw invalidRequest(body.error);
    const saved = await saveGrade(deps, {
      attemptId: c.req.param("attemptId"),
      graderSub: c.get("user").sub,
      items: body.data.items,
      overallComment: body.data.overallComment,
      version: body.data.version,
    });
    return c.json<SaveGradeResponse>(saved);
  });

  app.post("/attempts/:attemptId/grade/finalize", async (c) => {
    const body = finalizeGradeRequestSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) throw invalidRequest(body.error);
    const res = await finalizeGrade(deps, {
      attemptId: c.req.param("attemptId"),
      graderSub: c.get("user").sub,
      version: body.data.version,
    });
    return c.json({ finalizedAt: res.finalizedAt });
  });

  return app;
}
