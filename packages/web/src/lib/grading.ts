import type { Evaluation } from "@provenix/shared";

/** 評価の設定の表示（例：「5 段階・コメント欄あり」。docs/design.md §15.2） */
export function evaluationLabel(e: Evaluation): string {
  return `${e.scale} 段階・コメント欄${e.comment ? "あり" : "なし"}`;
}

/** 評価の選択肢（1〜scale。大きいほど良い） */
export function levelsOf(e: Pick<Evaluation, "scale">): number[] {
  return Array.from({ length: e.scale }, (_, i) => i + 1);
}

/** Step 10 より前の採点（点数で付けたもの。段階評価は無い。docs/design.md §15.9）の表示 */
export const LEGACY_GRADE = "Step 10 より前の採点（評価なし）";
