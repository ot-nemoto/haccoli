/** DynamoDB の条件付き書き込み・トランザクションの失敗の判定（core の内部で使う） */

/** @internal */
export function isConditionFailure(e: unknown): boolean {
  return e instanceof Error && e.name === "ConditionalCheckFailedException";
}

/** @internal トランザクションが取り消された理由（アイテムの順）。取り消し以外のエラーは undefined */
export function transactionFailureCodes(e: unknown): (string | undefined)[] | undefined {
  if (!(e instanceof Error) || e.name !== "TransactionCanceledException") return undefined;
  const reasons = (e as { CancellationReasons?: { Code?: string }[] }).CancellationReasons;
  return reasons?.map((r) => r.Code);
}

/**
 * @internal 同じアイテムへのトランザクションと重なって拒否された。トランザクションが衝突で取り消された
 * （条件の失敗は含まない）か、単独の書き込みが進行中のトランザクションと重なった（TransactionConflictException）
 */
export function isTransactionConflict(e: unknown): boolean {
  if (e instanceof Error && e.name === "TransactionConflictException") return true;
  const codes = transactionFailureCodes(e);
  return (
    !!codes && codes.includes("TransactionConflict") && !codes.includes("ConditionalCheckFailed")
  );
}

/**
 * @internal トランザクションの衝突（TransactionConflict）のときだけ、間を置いて試し直す（#108）。
 * 間は試すたびに広げ、ばらつきを付けて、同時に試し直した書き込みがまた重ならないようにする。
 * 試す回数を使い切ったとき・衝突以外のエラーは、そのまま投げる
 */
export async function retryOnTransactionConflict<T>(
  fn: () => Promise<T>,
  opts: { attempts?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 5;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let n = 1; ; n++) {
    try {
      return await fn();
    } catch (e) {
      if (n >= attempts || !isTransactionConflict(e)) throw e;
      await sleep(Math.round(25 * 2 ** (n - 1) * (0.5 + Math.random())));
    }
  }
}
