import { describe, expect, it } from "vitest";
import { evaluationLabel, levelsOf } from "./grading.js";

describe("段階評価の表示", () => {
  it("評価の設定を、段階数とコメント欄の有無で示す", () => {
    expect(evaluationLabel({ scale: 5, comment: true })).toBe("5 段階・コメント欄あり");
    expect(evaluationLabel({ scale: 3, comment: false })).toBe("3 段階・コメント欄なし");
  });

  it("評価の選択肢は 1〜段階数", () => {
    expect(levelsOf({ scale: 3 })).toEqual([1, 2, 3]);
    expect(levelsOf({ scale: 5 })).toEqual([1, 2, 3, 4, 5]);
  });
});
