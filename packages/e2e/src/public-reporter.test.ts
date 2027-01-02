import { describe, expect, it } from "vitest";
import { describeError } from "./public-reporter.js";

describe("公開のログに出すエラー（describeError）", () => {
  it("比べた値・エラーの文を出さず、場所と種類だけを出す", () => {
    const message = [
      "Error: \u001b[2mexpect(\u001b[22mreceived).toContain(expected)",
      "",
      'Received string: "候補者 someone@example.com"',
      "場所の偽物 packages/e2e/src/secret.ts:1:1",
    ].join("\n");
    const out = describeError({
      message,
      stack: `${message}\n    at open (/home/u/provenix/packages/e2e/src/fixture.ts:10:2)\n    at /home/u/provenix/packages/e2e/tests/admin.spec.ts:20:3\n    at node:internal/x:1:1`,
      location: { file: "/home/u/provenix/packages/e2e/src/fixture.ts", line: 10, column: 2 },
    });
    expect(out).toEqual([
      "種類: Error",
      "場所: packages/e2e/src/fixture.ts:10",
      "場所: packages/e2e/tests/admin.spec.ts:20",
    ]);
  });

  it("AWS に拒否されたときは、操作の名前だけを出す（ARN・アカウント ID は出さない）", () => {
    const message =
      "AccessDeniedException: User: arn:aws:sts::123456789012:assumed-role/x/y is not authorized to perform: dynamodb:Scan on resource: arn:aws:dynamodb:ap-northeast-1:123456789012:table/provenix";
    const out = describeError({ message, stack: message });
    expect(out).toEqual(["種類: AccessDeniedException", "AWS に拒否された操作: dynamodb:Scan"]);
  });

  it("投げられた値がエラーでなければ、値を出さない", () => {
    expect(describeError({ value: "someone@example.com" })).toEqual([]);
  });

  it("元のエラー（cause）も同じ形で出す", () => {
    const out = describeError({
      message: "Error: x",
      cause: { message: "TimeoutError: https://example.com" },
    });
    expect(out).toEqual(["種類: Error", "原因の種類: TimeoutError"]);
  });
});
