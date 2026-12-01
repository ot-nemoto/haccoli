import { examDefinitionSchema } from "@haccoli/shared/schemas";
import { describe, expect, it } from "vitest";
import {
  draftInputErrors,
  draftState,
  emptyDraft,
  evaluationOf,
  move,
  newQuestion,
  nextOptionId,
  nextQid,
  previewQuestion,
  removeOption,
  renameOption,
  setMultiple,
  withType,
} from "./examDraft.js";

describe("課題の編集", () => {
  it("新しい課題の最初の下書きに、問題文を入れれば公開の検証を通る", () => {
    const d = emptyDraft("ex", "題名");
    expect(examDefinitionSchema.safeParse(d).success).toBe(false);
    const q = d.questions[0];
    if (q) q.body = "問題文";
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

  it("新しい問題は、評価の設定を省略時の設定（5 段階・コメントあり）にする", () => {
    expect(newQuestion("text", []).evaluation).toEqual({ scale: 5, comment: true });
    // 設定の無い問題・足りない項目は、省略時の設定として扱う
    expect(evaluationOf({})).toEqual({ scale: 5, comment: true });
    expect(evaluationOf({ evaluation: { scale: 3 } })).toEqual({ scale: 3, comment: true });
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

describe("保存の前の確認", () => {
  it("下書きとして保存できない値を、項目を示して返す", () => {
    const d = emptyDraft("ex", "題名");
    expect(draftInputErrors(d)).toEqual([]);
    const bad = {
      ...d,
      questions: [
        { qid: "q1", type: "text" as const, body: "", maxLength: 0 },
        { qid: "q2", type: "file" as const, body: "", file: { maxSizeMB: 25 } },
        {
          qid: "q3",
          type: "choice" as const,
          body: "",
          options: Array.from({ length: 51 }, (_, i) => ({ id: `o${i}`, label: "" })),
        },
      ],
    };
    expect(draftInputErrors(bad)).toEqual([
      "問 1の最大文字数: 1〜100,000 の整数を入れてください",
      "問 2の最大サイズ: 20 MB 以下の正の数を入れてください",
      "問 3の選択肢: 50 個までにしてください",
    ]);
  });
});
