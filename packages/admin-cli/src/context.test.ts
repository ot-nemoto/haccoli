import { CloudFormationClient, DescribeStacksCommand } from "@aws-sdk/client-cloudformation";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { mockClient } from "aws-sdk-client-mock";
import { afterEach, describe, expect, it } from "vitest";
import { createContext, readStackOutputs } from "./context.js";

const outputs = (envName: string) =>
  Object.entries({
    UserPoolId: "pool",
    UserPoolClientId: "client",
    TableName: "provenix",
    AuditTableName: "provenix-audit",
    WebUrl: "https://example.cloudfront.net",
    SubmissionsBucket: "provenix-submissions-123456789012",
    ApiEndpoint: "https://abc.execute-api.ap-northeast-1.amazonaws.com",
    ApiFunctionName: "fn",
    EnvName: envName,
  }).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue }));

describe("スタックの出力", () => {
  it("--env と同じ環境のスタックなら、CLI が使う出力を返す", () => {
    expect(readStackOutputs(outputs("dev"), "dev")).toEqual({
      UserPoolId: "pool",
      UserPoolClientId: "client",
      TableName: "provenix",
      AuditTableName: "provenix-audit",
      WebUrl: "https://example.cloudfront.net",
      SubmissionsBucket: "provenix-submissions-123456789012",
      ApiEndpoint: "https://abc.execute-api.ap-northeast-1.amazonaws.com",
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

describe("スタックの取得", () => {
  const cfn = mockClient(CloudFormationClient);
  const sts = mockClient(STSClient);
  afterEach(() => {
    cfn.reset();
    sts.reset();
  });

  it("認証情報のアカウントにスタック Provenix がなければ、確かめる点を示して止まる", async () => {
    cfn.on(DescribeStacksCommand, { StackName: "Provenix" }).rejects(
      Object.assign(new Error("Stack with id Provenix does not exist"), {
        name: "ValidationError",
      }),
    );
    await expect(createContext("dev")).rejects.toThrow(
      "認証情報のアカウント（リージョン ap-northeast-1）にスタック Provenix がありません",
    );
  });

  it("ほかのエラーは、そのまま返す", async () => {
    cfn
      .on(DescribeStacksCommand)
      .rejects(Object.assign(new Error("expired"), { name: "ExpiredToken" }));
    await expect(createContext("dev")).rejects.toThrow("expired");
  });

  it("変更操作の実行者（監査ログの actor）は、CLI を実行した IAM のプリンシパル", async () => {
    cfn.on(DescribeStacksCommand, { StackName: "Provenix" }).resolves({
      Stacks: [
        {
          StackName: "Provenix",
          CreationTime: new Date(),
          StackStatus: "CREATE_COMPLETE",
          Outputs: outputs("dev"),
        },
      ],
    });
    sts.on(GetCallerIdentityCommand).resolves({
      Arn: "arn:aws:sts::123456789012:assumed-role/Admin/someone",
    });
    const ctx = await createContext("dev");
    expect(ctx.deps.actor).toEqual({
      type: "iam",
      arn: "arn:aws:sts::123456789012:assumed-role/Admin/someone",
    });
    expect(ctx.deps.tableName).toBe("provenix");
    expect(ctx.deps.auditTableName).toBe("provenix-audit");

    // 実行者が分からなければ、何も操作しない
    sts.on(GetCallerIdentityCommand).resolves({});
    await expect(createContext("dev")).rejects.toThrow(
      "実行者（IAM のプリンシパル）を取得できませんでした",
    );
  });
});
