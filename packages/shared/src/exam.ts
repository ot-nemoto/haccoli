import type { ChoiceQuestion, FileQuestion, Question, TextQuestion } from "./schemas.js";

export type {
  ChoiceQuestion,
  DraftQuestion,
  ExamDefinition,
  ExamDraftDefinition,
  FileQuestion,
  Question,
  TextQuestion,
} from "./schemas.js";

/** 評価の段階数（docs/design.md §15.2） */
export const EVALUATION_SCALES = [3, 5] as const;
export type EvaluationScale = (typeof EVALUATION_SCALES)[number];

/** 問題ごとの評価の設定 */
export interface Evaluation {
  /** 段階数。評価は 1〜scale の整数（大きいほど良い） */
  scale: EvaluationScale;
  /** 採点者のコメント欄を出すか */
  comment: boolean;
}

/** 評価の設定を省略したときの設定 */
export const DEFAULT_EVALUATION: Readonly<Evaluation> = { scale: 5, comment: true };

/**
 * 読み出した問題を今の形にする（§15.9）。Step 10 より前の版・下書きにある採点情報（rubric）を取り除き、
 * 評価の設定の無い問題（・足りない項目）には省略時の設定を入れる
 */
export function normalizeQuestion<Q extends { evaluation?: Partial<Evaluation> }>(
  q: Q,
): Omit<Q, "evaluation"> & { evaluation: Evaluation } {
  const { rubric: _rubric, ...rest } = q as Q & { rubric?: unknown };
  return {
    ...(rest as unknown as Omit<Q, "evaluation">),
    evaluation: { ...DEFAULT_EVALUATION, ...q.evaluation },
  };
}

/** 課題定義（公開した版・下書き）の問題を今の形にする */
export function normalizeDefinition<
  D extends { questions: { evaluation?: Partial<Evaluation> }[] },
>(definition: D): D {
  return { ...definition, questions: definition.questions.map(normalizeQuestion) };
}

/** 候補者に見せる問題（評価の設定を除外した型。フィールドを明示的に選んで組み立てる） */
export type CandidateQuestion =
  | Pick<TextQuestion, "qid" | "type" | "body" | "maxLength">
  | Pick<ChoiceQuestion, "qid" | "type" | "body" | "multiple" | "options">
  | Pick<FileQuestion, "qid" | "type" | "body" | "file">;

export function toCandidateQuestion(q: Question): CandidateQuestion {
  switch (q.type) {
    case "text":
      return { qid: q.qid, type: q.type, body: q.body, maxLength: q.maxLength };
    case "choice":
      return {
        qid: q.qid,
        type: q.type,
        body: q.body,
        multiple: q.multiple,
        options: q.options.map((o) => ({ id: o.id, label: o.label })),
      };
    case "file":
      return { qid: q.qid, type: q.type, body: q.body, file: { ...q.file } };
  }
}
