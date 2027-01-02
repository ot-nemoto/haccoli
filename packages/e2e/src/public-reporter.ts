import { appendFileSync } from "node:fs";
import type {
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestError,
  TestResult,
} from "@playwright/test/reporter";

/**
 * 公開リポジトリの GitHub Actions のログ用の報告（playwright.config.ts が GITHUB_ACTIONS のときに使う）。
 *
 * 標準の報告は、失敗すると比べた値（画面の文字）をそのまま出す。管理画面のテストでは、dev に登録してある人の
 * 氏名・メールアドレスが公開のログに出うるため、次のものだけを出す。
 * - テスト名・成否・件数・所要時間
 * - 失敗した場所（このリポジトリのファイル名と行）
 * - エラーの種類の名前と、AWS に拒否された操作の名前（どちらも決まった名前で、値を含まない）
 * エラーの文・比べた値・テスト中の標準出力は出さない
 */
export function describeError(error: TestError): string[] {
  const text = `${error.message ?? ""}\n${error.stack ?? ""}`;
  const out: string[] = [];
  const kind = /^([A-Za-z]{1,60}(?:Error|Exception)|Error): /.exec(stripAnsi(text))?.[1];
  if (kind) out.push(`種類: ${kind}`);
  const denied = /not authorized to perform: ([a-z0-9-]{1,40}:[A-Za-z]{1,60})/.exec(text)?.[1];
  if (denied) out.push(`AWS に拒否された操作: ${denied}`);
  for (const at of locations(error)) out.push(`場所: ${at}`);
  if (error.cause) out.push(...describeError(error.cause).map((l) => `原因の${l}`));
  return out;
}

/** スタックトレースの行のうち、このリポジトリのファイルだけを、リポジトリからの相対パスで返す */
function locations(error: TestError): string[] {
  const lines = (error.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l));
  if (error.location) lines.unshift(`${error.location.file}:${error.location.line}`);
  const found = lines.flatMap(
    (l) => /packages\/[a-z0-9-]+\/(?:src|tests)\/[A-Za-z0-9._-]+\.tsx?:\d+/.exec(l)?.[0] ?? [],
  );
  return [...new Set(found)];
}

const stripAnsi = (s: string) =>
  s.replaceAll(new RegExp(`${String.fromCharCode(27)}\\[\\d+m`, "g"), "");

const MARKS: Record<TestResult["status"], string> = {
  passed: "成功",
  failed: "失敗",
  timedOut: "時間切れ",
  skipped: "省略",
  interrupted: "中断",
};

export default class PublicReporter implements Reporter {
  private suite: Suite | undefined;
  /** テストの外（設定・読み込みなど）で起きたエラーの数 */
  private outside = 0;

  /** false だと、Playwright が標準の報告を足してしまう */
  printsToStdio(): boolean {
    return true;
  }

  onBegin(_config: unknown, suite: Suite): void {
    this.suite = suite;
    console.log(`E2E: ${suite.allTests().length} 件`);
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const title = test.titlePath().filter(Boolean).join(" › ");
    console.log(`[${MARKS[result.status]}] ${title}（${Math.round(result.duration / 1000)} 秒）`);
    for (const error of result.errors) this.printError(error);
  }

  onError(error: TestError): void {
    this.outside++;
    console.log("[失敗] テストの外でエラーが起きました");
    this.printError(error);
  }

  onEnd(result: FullResult): void {
    const count = { expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
    for (const t of this.suite?.allTests() ?? []) count[t.outcome()]++;
    const summary =
      `E2E の結果: ${result.status === "passed" ? "成功" : "失敗"}` +
      `（成功 ${count.expected}・失敗 ${count.unexpected}・不安定 ${count.flaky}・実行せず ${count.skipped}` +
      `・テストの外のエラー ${this.outside}、${Math.round(result.duration / 1000)} 秒）`;
    console.log(summary);
    const file = process.env.GITHUB_STEP_SUMMARY;
    if (file) appendFileSync(file, `${summary}\n`);
  }

  private printError(error: TestError): void {
    const lines = describeError(error);
    for (const l of lines.length > 0 ? lines : ["場所はわかりません"]) console.log(`    ${l}`);
  }
}
