import type { AnswerContent, AttemptStatus } from "./attempt.js";
import type { Section } from "./exam.js";
import type { GradeItem } from "./schemas.js";

export type { GradeItem } from "./schemas.js";

/** 採点割り当ての状態（§6.1 Assignment） */
export const ASSIGNMENT_STATUSES = ["ASSIGNED", "DRAFT", "DONE"] as const;
export type AssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number];

export const ASSIGNMENT_STATUS_LABELS: Record<AssignmentStatus, string> = {
  ASSIGNED: "未採点",
  DRAFT: "下書き",
  DONE: "確定",
};

/** 採点者が閲覧できる受験のステータス（提出済み以降） */
export const GRADABLE_STATUSES: readonly AttemptStatus[] = ["SUBMITTED", "GRADING", "GRADED"];

/**
 * 採点者向けの型には候補者の email を含めない（§6.1）。氏名のみ。
 */

/** GET /api/grader/assignments の要素 */
export interface GraderAssignmentSummary {
  attemptId: string;
  examTitle: string;
  candidateName: string;
  submittedAt?: string;
  assignedAt: string;
  assignmentStatus: AssignmentStatus;
}

/** GET /api/grader/attempts の要素（提出済み以降のすべての受験。docs/design.md §15.5） */
export interface GraderAttemptListItem {
  attemptId: string;
  examTitle: string;
  candidateName: string;
  status: AttemptStatus;
  submittedAt?: string;
  /** 自分の割り当ての状態（割り当てられていなければ無い） */
  assignmentStatus?: AssignmentStatus;
}

/** GET /api/grader/attempts のレスポンス */
export interface GraderAttemptListResponse {
  items: GraderAttemptListItem[];
  /** 続きがあるときだけ */
  cursor?: string;
}

/**
 * ほかの採点者の評価（docs/design.md §15.4）。確定した評価だけを含め、
 * 確定していない採点者は氏名と状態だけ
 */
export interface OtherEvaluation {
  graderName: string;
  status: AssignmentStatus;
  /** 確定したときだけ */
  grade?: Omit<GraderGrade, "version" | "updatedAt">;
}

export interface GraderGrade {
  items: Record<string, GradeItem>;
  /** Step 10 より前の採点（点数で付けたもの。段階評価は無い。§15.9） */
  legacy?: boolean;
  overallComment: string;
  /** 未保存なら 0 */
  version: number;
  updatedAt?: string;
  finalizedAt?: string;
}

/** GET /api/grader/attempts/{attemptId} */
export interface GraderAttemptDetail {
  attemptId: string;
  examTitle: string;
  candidateName: string;
  submittedAt?: string;
  /** 自分の割り当ての状態（割り当てられていなければ無い。無ければ評価できず、見るだけ） */
  assignmentStatus?: AssignmentStatus;
  intro: string;
  /** セクション（見出し・説明文・問題。§16）。問題は評価の設定を含む */
  sections: Section[];
  answers: Record<string, { content: AnswerContent; updatedAt: string }>;
  /** 自分の評価（割り当てられていなければ空） */
  grade: GraderGrade;
  /** ほかの採点者の評価（割り当てた順。§15.4） */
  others: OtherEvaluation[];
}

/** PUT .../grade のレスポンス */
export interface SaveGradeResponse {
  version: number;
  updatedAt: string;
}

/** POST .../download-url のレスポンス */
export interface DownloadUrlResponse {
  url: string;
}

/**
 * 評価（level）の付いていない問題の qid（questions の順）。確定はすべての問題に評価があるときだけできる（§15.3）
 */
export function unevaluatedQuestions(
  questions: readonly { qid: string }[],
  items: Record<string, GradeItem>,
): string[] {
  return questions.filter((q) => items[q.qid]?.level === undefined).map((q) => q.qid);
}
