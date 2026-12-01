import { describe, expect, it } from "vitest";
import {
  normalizeDefinition,
  questionLabels,
  questionNumbers,
  questionsOf,
  sectionHeading,
  toCandidateSection,
} from "./exam.js";

const q = (qid: string) => ({ qid, type: "text" as const, body: qid, maxLength: 10 });
const def = {
  examId: "ex",
  title: "t",
  intro: "",
  sections: [
    { title: "基本問題", body: "説明", questions: [q("a"), q("b")] },
    { title: "応用問題", questions: [q("c")] },
  ],
};

describe("セクションと番号（docs/design.md §16）", () => {
  it("問題はセクションの順・その中の順。番号は「1-1」「2-1」", () => {
    expect(questionsOf(def).map((x) => x.qid)).toEqual(["a", "b", "c"]);
    expect(questionNumbers(def)).toEqual(["1-1", "1-2", "2-1"]);
    expect([...questionLabels(def)]).toEqual([
      ["a", "1-1"],
      ["b", "1-2"],
      ["c", "2-1"],
    ]);
    expect(sectionHeading(1, "応用問題")).toBe("2. 応用問題");
  });

  it("セクションの無い古い形は、見出し「問題」のセクション 1 つにまとめ、rubric を除き評価の設定を補う", () => {
    const old = {
      examId: "ex",
      title: "t",
      intro: "",
      questions: [{ ...q("a"), rubric: { points: 1 } }, q("b")],
    };
    const d = normalizeDefinition(old as unknown as typeof def);
    expect(d).not.toHaveProperty("questions");
    expect(d.sections).toHaveLength(1);
    expect(d.sections[0]?.title).toBe("問題");
    expect(d.sections[0]?.questions[0]).toEqual({
      ...q("a"),
      evaluation: { scale: 5, comment: true },
    });
  });

  it("今の形はそのまま（問題の評価の設定だけ補う）", () => {
    const d = normalizeDefinition(def);
    expect(d.sections.map((s) => [s.title, s.body])).toEqual([
      ["基本問題", "説明"],
      ["応用問題", undefined],
    ]);
    // normalizeDefinition は評価の設定を補う（型は入力のまま）
    const evaluations = questionsOf(d).map(
      (x) => (x as { evaluation?: { scale: number } }).evaluation,
    );
    expect(evaluations.every((e) => e?.scale === 5)).toBe(true);
  });

  it("候補者には見出し・説明文と、評価の設定を除いた問題を渡す", () => {
    const s = toCandidateSection({
      title: "基本問題",
      body: "説明",
      questions: [{ ...q("a"), evaluation: { scale: 3, comment: false } }],
    });
    expect(s).toEqual({ title: "基本問題", body: "説明", questions: [q("a")] });
  });
});
