import { describe, expect, it } from "vitest";
import { readStackOutputs } from "./context.js";

const outputs = (envName: string) =>
  Object.entries({
    UserPoolId: "pool",
    UserPoolClientId: "client",
    TableName: "haccoli",
    AuditTableName: "haccoli-audit",
    WebUrl: "https://example.cloudfront.net",
    SubmissionsBucket: "haccoli-submissions-123456789012",
    ApiFunctionName: "fn",
    EnvName: envName,
  }).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue }));

describe("スタックの出力", () => {
  it("--env と同じ環境のスタックなら、CLI が使う出力を返す", () => {
    expect(readStackOutputs(outputs("dev"), "dev")).toEqual({
      UserPoolId: "pool",
      UserPoolClientId: "client",
      TableName: "haccoli",
      AuditTableName: "haccoli-audit",
      WebUrl: "https://example.cloudfront.net",
      SubmissionsBucket: "haccoli-submissions-123456789012",
    });
  });

  it("--env と違う環境のスタック（認証情報のアカウントの取り違え）なら止まる", () => {
    expect(() => readStackOutputs(outputs("prod"), "dev")).toThrow(
      "--env は dev ですが、認証情報のアカウントのスタックは prod です",
    );
    expect(() => readStackOutputs(outputs("dev"), "prod")).toThrow("スタックは dev です");
  });

  it("環境名の出力がない古いスタックでは止まる", () => {
    const old = outputs("dev").filter((o) => o.OutputKey !== "EnvName");
    expect(() => readStackOutputs(old, "dev")).toThrow("出力 EnvName がありません");
  });
});
