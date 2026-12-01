import type { ChoiceQuestion, FileQuestion, Question, Section, TextQuestion } from "./schemas.js";

export type {
  ChoiceQuestion,
  DraftQuestion,
  DraftSection,
  ExamDefinition,
  ExamDraftDefinition,
  FileQuestion,
  Question,
  Section,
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

/** 評価の設定を省略したときの設定（画面で問題を追加したとき・exam.json で省略したとき。§15.2） */
export const DEFAULT_EVALUATION: Readonly<Evaluation> = { scale: 3, comment: true };

/**
 * 評価の設定の無い、保存済みの古い版・下書き（Step 10 より前）を読むときの設定（§15.9）。
 * 初期値を 3 段階に変えた（v1.3）後も、保存済みのデータの意味は変えない（付けた評価が段階の範囲を外れないように）
 */
export const LEGACY_EVALUATION: Readonly<Evaluation> = { scale: 5, comment: true };

/**
 * 読み出した問題を今の形にする（§15.9）。Step 10 より前の版・下書きにある採点情報（rubric）を取り除き、
 * 評価の設定の無い問題（・足りない項目）には fallback（既定は古いデータの設定）を入れる
 */
export function normalizeQuestion<Q extends { evaluation?: Partial<Evaluation> }>(
  q: Q,
  fallback: Readonly<Evaluation> = LEGACY_EVALUATION,
): Omit<Q, "evaluation"> & { evaluation: Evaluation } {
  const { rubric: _rubric, ...rest } = q as Q & { rubric?: unknown };
  return {
    ...(rest as unknown as Omit<Q, "evaluation">),
    evaluation: { ...fallback, ...q.evaluation },
  };
}

/** セクションの数・問題の数（全体）の上限（docs/design.md §16.2） */
export const MAX_SECTIONS = 20;
export const MAX_QUESTIONS = 100;

/** Step 11 より前の課題（セクションの無い形）をまとめるセクションの見出し（§16.5） */
export const LEGACY_SECTION_TITLE = "問題";

type AnyQuestion = { qid: string; evaluation?: Partial<Evaluation> };

/**
 * 読み出した課題定義（公開した版・下書き）を今の形にする（§15.9・§16.5）。
 * - セクションの無い形（直下に questions）は、見出し「問題」のセクション 1 つにまとめる
 * - 問題の採点情報（rubric）を取り除き、評価の設定の無い問題には省略時の設定を入れる
 * 版・下書きを読み出す関数だけが呼ぶ（課題定義を使う処理は、すべてそこを通る）
 */
export function normalizeDefinition<D extends { sections: { questions: AnyQuestion[] }[] }>(
  definition: D,
  /** 評価の設定の無い問題に入れる設定。保存済みのデータを読むときは古いデータの設定（既定） */
  fallback: Readonly<Evaluation> = LEGACY_EVALUATION,
): D {
  const { questions: legacy, ...rest } = definition as D & { questions?: AnyQuestion[] };
  const stored = (rest as unknown as Partial<D>).sections;
  const sections = stored ?? (legacy ? [{ title: LEGACY_SECTION_TITLE, questions: legacy }] : []);
  return {
    ...(rest as unknown as D),
    sections: sections.map((s) => ({
      ...s,
      questions: s.questions.map((q) => normalizeQuestion(q, fallback)),
    })),
  };
}

/** 問題をセクションの順・その中の順に並べた一覧（§16.2） */
export function questionsOf<Q>(definition: {
  sections: readonly { questions: readonly Q[] }[];
}): Q[] {
  return definition.sections.flatMap((s) => [...s.questions]);
}

/** 問題の番号（「1-1」の形）。questionsOf と同じ順 */
export function questionNumbers(definition: {
  sections: readonly { questions: readonly unknown[] }[];
}): string[] {
  return definition.sections.flatMap((s, i) => s.questions.map((_, j) => `${i + 1}-${j + 1}`));
}

/** qid → 番号（「1-1」の形。§16.1）。qid が重なっていれば先に出た方 */
export function questionLabels(definition: {
  sections: readonly { questions: readonly { qid: string }[] }[];
}): Map<string, string> {
  const labels = new Map<string, string>();
  definition.sections.forEach((s, i) => {
    s.questions.forEach((q, j) => {
      if (!labels.has(q.qid)) labels.set(q.qid, `${i + 1}-${j + 1}`);
    });
  });
  return labels;
}

/** セクションの見出しの表示（「1. 基本問題」の形） */
export function sectionHeading(index: number, title: string): string {
  return `${index + 1}. ${title}`;
}

/** 候補者に見せるセクション（見出し・説明文と、候補者に見せる問題） */
export interface CandidateSection {
  title: string;
  body?: string;
  questions: CandidateQuestion[];
}

export function toCandidateSection(s: Section): CandidateSection {
  return {
    title: s.title,
    ...(s.body ? { body: s.body } : {}),
    questions: s.questions.map(toCandidateQuestion),
  };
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
