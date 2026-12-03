import { describe, expect, it, vi } from "vitest";
import { isTransactionConflict, retryOnTransactionConflict } from "./ddb-errors.js";

const txCanceled = (codes: string[]) =>
  Object.assign(new Error("Transaction cancelled"), {
    name: "TransactionCanceledException",
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

describe("isTransactionConflict", () => {
  it("衝突だけで取り消されたときに true", () => {
    expect(isTransactionConflict(txCanceled(["TransactionConflict", "None"]))).toBe(true);
    expect(isTransactionConflict(txCanceled(["None", "TransactionConflict"]))).toBe(true);
  });

  it("単独の書き込みが進行中のトランザクションと重なったときも true（#110）", () => {
    expect(
      isTransactionConflict(
        Object.assign(new Error("conflict"), { name: "TransactionConflictException" }),
      ),
    ).toBe(true);
  });

  it("条件の失敗を含むとき・取り消し以外のエラーは false", () => {
    expect(
      isTransactionConflict(txCanceled(["ConditionalCheckFailed", "TransactionConflict"])),
    ).toBe(false);
    expect(isTransactionConflict(txCanceled(["None", "ConditionalCheckFailed"]))).toBe(false);
    expect(isTransactionConflict(new Error("boom"))).toBe(false);
  });
});

describe("retryOnTransactionConflict", () => {
  const sleep = vi.fn(async (_ms: number) => {});

  it("衝突のあとは間を置いて試し直し、成功した結果を返す", async () => {
    sleep.mockClear();
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(txCanceled(["TransactionConflict", "None"]))
      .mockRejectedValueOnce(txCanceled(["TransactionConflict", "None"]))
      .mockResolvedValueOnce("ok");
    await expect(retryOnTransactionConflict(fn, { sleep })).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    // 間は試すたびに広げる（ばらつきは 0.5〜1.5 倍）
    const [first, second] = sleep.mock.calls.map(([ms]) => ms);
    expect(first).toBeGreaterThanOrEqual(12);
    expect(first).toBeLessThanOrEqual(38);
    expect(second).toBeGreaterThanOrEqual(25);
    expect(second).toBeLessThanOrEqual(75);
  });

  it("衝突が続けば、試す回数を使い切ったところで投げる", async () => {
    sleep.mockClear();
    const err = txCanceled(["TransactionConflict", "None"]);
    const fn = vi.fn<() => Promise<string>>().mockRejectedValue(err);
    await expect(retryOnTransactionConflict(fn, { sleep, attempts: 3 })).rejects.toBe(err);
    expect(fn).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("条件の失敗・ほかのエラーは試し直さない", async () => {
    for (const err of [txCanceled(["ConditionalCheckFailed", "None"]), new Error("boom")]) {
      const fn = vi.fn<() => Promise<string>>().mockRejectedValue(err);
      await expect(retryOnTransactionConflict(fn, { sleep })).rejects.toBe(err);
      expect(fn).toHaveBeenCalledTimes(1);
    }
  });
});
