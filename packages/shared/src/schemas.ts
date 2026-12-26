import * as z from "zod";
import { DEFAULT_EVALUATION, EVALUATION_SCALES, MAX_QUESTIONS, MAX_SECTIONS } from "./exam.js";
import { ROLES } from "./roles.js";

/**
 * zod スキーマ（サーバー側の検証用）。画面のバンドルに zod を含めないよう、
 * パッケージの入口（index）からは再エクスポートせず @provenix/shared/schemas で読み込む。
 *
 * 課題定義（docs/design.md §5）。exams/<examId>/exam.json の本文ファイル参照を
 * 読み込んで展開した後の形。1 版 = DynamoDB の 1 アイテムとして保存する。
 */

const id = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "英小文字・数字・ハイフン（先頭は英数字、63 文字以内）");

// EVALUATION_SCALES と同じ値
const scaleSchema = z.union([z.literal(3), z.literal(5)]);

/**
 * 問題ごとの評価の設定（docs/design.md §15.2）。候補者向け API では除外する。
 * 省略時は 3 段階・コメントあり。配点・正解・採点基準（rubric）は持たない
 */
export const evaluationSchema = z
  .object({
    /** 段階数。評価は 1〜scale の整数（大きいほど良い） */
    scale: scaleSchema,
    /** 採点者のコメント欄を出すか */
    comment: z.boolean(),
  })
  .strict();

const base = {
  qid: id,
  /** 問題文（Markdown） */
  body: z.string().min(1),
  evaluation: evaluationSchema.default(() => ({ ...DEFAULT_EVALUATION })),
};

export const textQuestionSchema = z
  .object({
    ...base,
    type: z.literal("text"),
    maxLength: z.number().int().positive().max(100_000).default(20_000),
  })
  .strict();

export const choiceQuestionSchema = z
  .object({
    ...base,
    type: z.literal("choice"),
    multiple: z.boolean().default(false),
    options: z
      .array(z.object({ id, label: z.string().min(1) }).strict())
      .min(2)
      .refine((opts) => new Set(opts.map((o) => o.id)).size === opts.length, "選択肢 id が重複"),
  })
  .strict();

export const fileQuestionSchema = z
  .object({
    ...base,
    type: z.literal("file"),
    file: z
      .object({
        maxSizeMB: z.number().positive().max(20).default(20),
        extensions: z.array(z.literal(".zip")).default([".zip"]),
      })
      .strict()
      .default({ maxSizeMB: 20, extensions: [".zip"] }),
  })
  .strict();

export const questionSchema = z.discriminatedUnion("type", [
  textQuestionSchema,
  choiceQuestionSchema,
  fileQuestionSchema,
]);

/** セクションの問題の数（全体） */
const questionCount = (sections: readonly { questions: readonly unknown[] }[]) =>
  sections.reduce((n, s) => n + s.questions.length, 0);

/** セクション（docs/design.md §16.2）。見出しと任意の説明文、1 問以上の問題 */
export const sectionSchema = z
  .object({
    /** 見出し（「1. 見出し」と示す） */
    title: z.string().min(1).max(200),
    /** 説明文（Markdown） */
    body: z.string().max(100_000).optional(),
    questions: z.array(questionSchema).min(1),
  })
  .strict();

export const examDefinitionSchema = z
  .object({
    examId: id,
    title: z.string().min(1).max(200),
    /** 冒頭説明（Markdown） */
    intro: z.string(),
    /** 問題はすべてどれかのセクションに入れる（§16.1） */
    sections: z
      .array(sectionSchema)
      .min(1)
      .max(MAX_SECTIONS)
      .refine(
        (ss) => questionCount(ss) <= MAX_QUESTIONS,
        `問題は全体で ${MAX_QUESTIONS} 問までです`,
      )
      .refine((ss) => {
        const qids = ss.flatMap((s) => s.questions.map((q) => q.qid));
        return new Set(qids).size === qids.length;
      }, "qid が重複しています"),
  })
  .strict();

/**
 * 課題の下書き（docs/design.md §14.5）。編集の途中の内容を保存できるよう、公開時の検証
 * （examDefinitionSchema）より緩くし、形（項目名・型・長さの上限）だけを確かめる。
 * 未入力の問題文・選択肢の不足・qid の重複などは、公開の前に直すべき点として返す
 */
const draftId = z.string().max(63);
const draftText = z.string().max(100_000);
export const draftQuestionSchema = z
  .object({
    qid: draftId,
    type: z.enum(["text", "choice", "file"]),
    body: draftText,
    evaluation: z
      .object({ scale: scaleSchema.optional(), comment: z.boolean().optional() })
      .strict()
      .optional(),
    maxLength: z.number().int().positive().max(100_000).optional(),
    multiple: z.boolean().optional(),
    options: z
      .array(z.object({ id: draftId, label: z.string().max(1_000) }).strict())
      .max(50)
      .optional(),
    file: z
      .object({
        maxSizeMB: z.number().positive().max(20).optional(),
        extensions: z.array(z.literal(".zip")).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const draftSectionSchema = z
  .object({
    title: z.string().max(200),
    body: draftText.optional(),
    questions: z.array(draftQuestionSchema).max(MAX_QUESTIONS),
  })
  .strict();

export const examDraftSchema = z
  .object({
    examId: id,
    title: z.string().max(200),
    intro: draftText,
    sections: z
      .array(draftSectionSchema)
      .max(MAX_SECTIONS)
      .refine(
        (ss) => questionCount(ss) <= MAX_QUESTIONS,
        `問題は全体で ${MAX_QUESTIONS} 問までです`,
      ),
  })
  .strict();

export type DraftQuestion = z.infer<typeof draftQuestionSchema>;
export type DraftSection = z.infer<typeof draftSectionSchema>;
export type ExamDraftDefinition = z.infer<typeof examDraftSchema>;

/** PUT /api/admin/exams/{examId}/draft */
export const adminSaveDraftRequestSchema = z
  .object({
    definition: examDraftSchema,
    /** 読み込んだ時点の下書きの版（下書きがなければ 0）。楽観ロックに使う */
    version: z.number().int().nonnegative(),
    /** 元にした版を、今の最新版に付け替える（最新版の内容から作り直したとき）。元にした版はサーバーが決める */
    rebase: z.boolean().default(false),
    /**
     * 下書きを初めて作るとき（version 0）だけ使う、画面が編集を始めた公開版。編集を始めた後に新しい版が
     * 公開されていたら、元にした版を古いままにする（公開を止めて作り直しを促す）。省略すると今の最新版
     */
    startedFrom: z.number().int().nonnegative().optional(),
    /** 新しい課題として作る（既にある課題 ID なら 409） */
    create: z.boolean().default(false),
  })
  .strict();

/** POST /api/admin/exams/{examId}/publish */
export const adminPublishDraftRequestSchema = z
  .object({ version: z.number().int().positive() })
  .strict();

export type TextQuestion = z.infer<typeof textQuestionSchema>;
export type ChoiceQuestion = z.infer<typeof choiceQuestionSchema>;
export type FileQuestion = z.infer<typeof fileQuestionSchema>;
export type Question = z.infer<typeof questionSchema>;
export type Section = z.infer<typeof sectionSchema>;
export type ExamDefinition = z.infer<typeof examDefinitionSchema>;

/** 回答内容（§5.1） */
export const textAnswerSchema = z.object({ text: z.string() }).strict();
export const choiceAnswerSchema = z.object({ selected: z.array(z.string()) }).strict();
/** ファイル提出の保存リクエスト。サイズ・ハッシュはサーバーが S3 の実体から求める */
export const fileAnswerRequestSchema = z
  .object({ fileKey: z.string().min(1).max(1024), fileName: z.string().min(1).max(255) })
  .strict();
export type TextAnswer = z.infer<typeof textAnswerSchema>;
export type ChoiceAnswer = z.infer<typeof choiceAnswerSchema>;
/** 保存されたファイル提出（§5.1） */
export interface FileAnswer {
  fileKey: string;
  /** 表示用の元のファイル名 */
  fileName: string;
  size: number;
  /** 提出物の同一性確認用（16 進） */
  sha256: string;
  uploadedAt: string;
}
export type AnswerContent = TextAnswer | ChoiceAnswer | FileAnswer;

/** POST /api/candidate/attempts/{attemptId}/answers/{qid}/upload-url */
export const uploadUrlRequestSchema = z
  .object({ fileName: z.string().min(1).max(255), size: z.number().int().positive() })
  .strict();

/** PUT /api/candidate/attempts/{attemptId}/answers/{qid} */
export const saveAnswerRequestSchema = z
  .object({
    content: z.unknown(),
    /** 読み込んだ時点の版（未保存なら 0）。楽観ロックに使う */
    version: z.number().int().nonnegative(),
  })
  .strict();
export type SaveAnswerRequest = { content: AnswerContent; version: number };

/**
 * 採点（問題ごとの段階評価・コメント。§15.3）。段階の上限（その問題の scale）と、
 * コメント欄の有無は課題定義によるため、サーバーが課題定義と照らして確かめる
 */
export const gradeItemSchema = z
  .object({
    level: z
      .number()
      .int()
      .min(1)
      .max(Math.max(...EVALUATION_SCALES))
      .optional(),
    comment: z.string().max(10_000).optional(),
  })
  .strict();

/** PUT /api/grader/attempts/{attemptId}/grade */
export const saveGradeRequestSchema = z
  .object({
    items: z.record(z.string(), gradeItemSchema),
    overallComment: z.string().max(10_000).default(""),
    /** 読み込んだ時点の版（未保存なら 0）。楽観ロックに使う */
    version: z.number().int().nonnegative(),
  })
  .strict();

/** POST /api/grader/attempts/{attemptId}/grade/finalize */
export const finalizeGradeRequestSchema = z
  .object({ version: z.number().int().positive() })
  .strict();

export type GradeItem = z.infer<typeof gradeItemSchema>;

/** 管理者 API（docs/design.md §14.6） */
export const adminCreateUserRequestSchema = z
  .object({
    email: z.string().trim().min(3).max(254),
    name: z.string().trim().min(1).max(100),
    roles: z.array(z.enum(ROLES)).min(1).max(ROLES.length),
  })
  .strict();

export const adminSetRolesRequestSchema = z
  .object({
    roles: z
      .array(z.enum(["grader", "admin"]))
      .min(1)
      .max(2),
  })
  .strict();

const deadlineDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const adminIssueAttemptRequestSchema = z
  .object({
    email: z.string().trim().min(3).max(254),
    examId: z.string().min(1).max(100),
    deadline: deadlineDate,
  })
  .strict();

export const adminExtendAttemptRequestSchema = z.object({ deadline: deadlineDate }).strict();

export const adminAssignRequestSchema = z
  .object({ graderEmails: z.array(z.string().trim().min(3).max(254)).min(1).max(20) })
  .strict();

/** POST /api/auth/start（docs/design.md §17.2） */
export const loginStartRequestSchema = z.object({ email: z.string().trim().min(3).max(254) });

/** POST /api/auth/verify（docs/design.md §17.2） */
export const loginVerifyRequestSchema = z.object({
  email: z.string().trim().min(3).max(254),
  code: z
    .string()
    .trim()
    .regex(/^[0-9]{6,8}$/),
  // Cognito の Session（数 KB）
  challenge: z.string().min(1).max(8192),
  screen: z.enum(ROLES),
});
