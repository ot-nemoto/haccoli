import type { ExamDraftDefinition } from "@provenix/shared";
import { examDefinitionSchema } from "@provenix/shared/schemas";
import { describe, expect, it } from "vitest";
import {
  addQuestion,
  addSection,
  allQids,
  canMoveQuestion,
  canRemoveSection,
  draftInputErrors,
  draftState,
  emptyDraft,
  evaluationOf,
  move,
  moveQuestion,
  moveSection,
  newQuestion,
  nextOptionId,
  nextQid,
  previewQuestion,
  removeOption,
  removeSection,
  renameOption,
  setMultiple,
  withType,
} from "./examDraft.js";

describe("課題の編集", () => {
  it("新しい課題は見出しが空のセクション 1 つと問題 1 つ。見出しと問題文を入れれば公開の検証を通る", () => {
    const d = emptyDraft("ex", "題名");
    expect(d.sections).toHaveLength(1);
    expect(d.sections[0]?.questions).toHaveLength(1);
    expect(examDefinitionSchema.safeParse(d).success).toBe(false);
    const section = d.sections[0];
    const q = section?.questions[0];
    if (section && q) {
      q.body = "問題文";
      expect(examDefinitionSchema.safeParse(d).success).toBe(false);
      section.title = "基本問題";
    }
    expect(examDefinitionSchema.safeParse(d).success).toBe(true);
  });

  it("qid・選択肢の id は、使われていないものを順に選ぶ", () => {
    expect(nextQid([])).toBe("q1");
    expect(nextQid(["q1", "q2"])).toBe("q3");
    // 削除で空いた番号は、既存の数より後ろから探す
    expect(nextQid(["q1", "q3"])).toBe("q4");
    expect(nextOptionId(["a", "b"])).toBe("c");
    expect(nextOptionId(["b"])).toBe("a");
  });

  it("新しい問題は、評価の設定を省略時の設定（3 段階・コメントあり）にする", () => {
    expect(newQuestion("text", []).evaluation).toEqual({ scale: 3, comment: true });
    // 設定の無い問題・足りない項目は、省略時の設定として扱う
    expect(evaluationOf({})).toEqual({ scale: 3, comment: true });
    expect(evaluationOf({ evaluation: { scale: 5 } })).toEqual({ scale: 5, comment: true });
  });

  it("回答形式を変えると、使わない項目を消し、使う項目を既定値で補う。評価の設定は残す", () => {
    const choice = newQuestion("choice", []);
    expect(choice).toMatchObject({ multiple: false, options: [{ id: "a" }, { id: "b" }] });
    const text = withType(
      { ...choice, body: "本文", evaluation: { scale: 3, comment: false } },
      "text",
    );
    expect(text).toEqual({
      qid: "q1",
      type: "text",
      body: "本文",
      evaluation: { scale: 3, comment: false },
      maxLength: 20_000,
    });
    expect(withType(text, "file")).toMatchObject({ file: { maxSizeMB: 20 } });
    expect(withType(text, "file")).not.toHaveProperty("maxLength");
    expect(withType(text, "choice").evaluation).toEqual({ scale: 3, comment: false });
  });

  it("並べ替えは範囲内だけ", () => {
    expect(move(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
    expect(move(["a", "b", "c"], 0, -1)).toEqual(["a", "b", "c"]);
    expect(move(["a", "b", "c"], 2, 1)).toEqual(["a", "b", "c"]);
  });

  it("プレビューは候補者に見せる形にし、評価の設定を含めない", () => {
    const q = withType(
      { qid: "q1", type: "choice", body: "本文", evaluation: { scale: 3, comment: true } },
      "choice",
    );
    expect(previewQuestion(q)).toEqual({
      qid: "q1",
      type: "choice",
      body: "本文",
      multiple: false,
      options: [
        { id: "a", label: "" },
        { id: "b", label: "" },
      ],
    });
  });

  it("下書きの状態", () => {
    const draft = {
      version: 2,
      title: "",
      baseVersion: 3,
      updatedAt: "",
      updatedBy: { sub: "", name: "" },
    };
    expect(draftState({ latestVersion: 3 })).toBe("none");
    expect(draftState({ latestVersion: 3, draft })).toBe("unpublished");
    expect(draftState({ latestVersion: 3, draft: { ...draft, publishedVersion: 3 } })).toBe(
      "published",
    );
    expect(draftState({ latestVersion: 4, draft })).toBe("stale");
    // 未公開の課題
    expect(draftState({ draft: { ...draft, baseVersion: 0 } })).toBe("unpublished");
  });
});

describe("選択肢", () => {
  const choice = () => ({
    ...withType({ qid: "q1", type: "choice" as const, body: "本文" }, "choice"),
    options: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
      { id: "c", label: "C" },
    ],
  });

  it("選択肢を削除・ID を変更する。複数選択を切り替える", () => {
    expect(removeOption(choice(), 2).options?.map((o) => o.id)).toEqual(["a", "b"]);
    expect(renameOption(choice(), 2, "z").options?.map((o) => o.id)).toEqual(["a", "b", "z"]);
    expect(setMultiple(choice(), true).multiple).toBe(true);
  });
});

describe("セクション（docs/design.md §16.3）", () => {
  const text = (qid: string) => ({ qid, type: "text" as const, body: qid });
  const def = (...sections: string[][]): ExamDraftDefinition => ({
    examId: "ex",
    title: "t",
    intro: "",
    sections: sections.map((qids, i) => ({ title: `s${i + 1}`, questions: qids.map(text) })),
  });
  const shape = (d: ExamDraftDefinition) => d.sections.map((s) => s.questions.map((q) => q.qid));

  it("問題の上へ・下へは、セクションの境目をまたいで前の末尾・次の先頭へ動く", () => {
    const d = def(["a", "b"], ["c"]);
    expect(shape(moveQuestion(d, 0, 0, 1))).toEqual([["b", "a"], ["c"]]);
    expect(shape(moveQuestion(d, 0, 1, 1))).toEqual([["a"], ["b", "c"]]);
    expect(shape(moveQuestion(d, 1, 0, -1))).toEqual([["a", "b", "c"], []]);
    // 課題全体の先頭・末尾は動かせない
    expect(canMoveQuestion(d, 0, 0, -1)).toBe(false);
    expect(canMoveQuestion(d, 1, 0, 1)).toBe(false);
    expect(canMoveQuestion(d, 0, 1, 1)).toBe(true);
    // 空のセクションも、またいだ先として使える
    expect(shape(moveQuestion(def(["a"], [], ["c"]), 0, 0, 1))).toEqual([[], ["a"], ["c"]]);
  });

  it("セクションの削除は、中に問題が無く、最後の 1 つでないときだけ", () => {
    const d = def(["a"], []);
    expect(canRemoveSection(d, 0)).toBe(false);
    expect(canRemoveSection(d, 1)).toBe(true);
    expect(shape(removeSection(d, 1))).toEqual([["a"]]);
    expect(removeSection(d, 0)).toBe(d);
    expect(canRemoveSection(def([]), 0)).toBe(false);
  });

  it("セクションの追加・並べ替え。問題の追加は、そのセクションの末尾に、課題全体で使われていない qid で足す", () => {
    const d = addSection(def(["q1"], ["q2"]));
    expect(d.sections[2]).toEqual({ title: "", questions: [] });
    expect(shape(moveSection(d, 0, 1))).toEqual([["q2"], ["q1"], []]);
    const added = addQuestion(d, 0, "choice");
    expect(shape(added)).toEqual([["q1", "q3"], ["q2"], []]);
    expect(allQids(added)).toEqual(["q1", "q3", "q2"]);
  });
});

describe("保存の前の確認", () => {
  it("下書きとして保存できない値を、項目（セクション・「1-1」の番号）を示して返す", () => {
    const d = emptyDraft("ex", "題名");
    expect(draftInputErrors(d)).toEqual([]);
    const bad: ExamDraftDefinition = {
      ...d,
      sections: [
        {
          title: "あ".repeat(201),
          questions: [{ qid: "q1", type: "text" as const, body: "", maxLength: 0 }],
        },
        {
          title: "s2",
          body: "あ".repeat(100_001),
          questions: [
            { qid: "q2", type: "file" as const, body: "", file: { maxSizeMB: 25 } },
            {
              qid: "q3",
              type: "choice" as const,
              body: "",
              options: Array.from({ length: 51 }, (_, i) => ({ id: `o${i}`, label: "" })),
            },
          ],
        },
      ],
    };
    expect(draftInputErrors(bad)).toEqual([
      "セクション 1の見出し: 200 文字以内にしてください",
      "セクション 2の説明文: 長すぎます",
      "1-1の最大文字数: 1〜100,000 の整数を入れてください",
      "2-1の最大サイズ: 20 MB 以下の正の数を入れてください",
      "2-2の選択肢: 50 個までにしてください",
    ]);
  });

  it("セクションは 20 個まで、問題は全体で 100 問まで", () => {
    const many: ExamDraftDefinition = {
      ...emptyDraft("ex", "題名"),
      sections: Array.from({ length: 21 }, (_, i) => ({
        title: "s",
        questions: Array.from({ length: 5 }, (_, j) => ({
          qid: `q${i}-${j}`,
          type: "text" as const,
          body: "",
        })),
      })),
    };
    expect(draftInputErrors(many)).toEqual([
      "セクション: 20 個までにしてください",
      "問題: 全体で 100 問までにしてください",
    ]);
  });
});
