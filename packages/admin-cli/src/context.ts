import { CloudFormationClient, DescribeStacksCommand } from "@aws-sdk/client-cloudformation";
import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { AuditedUserDeps } from "@provenix/core";

export type EnvName = "dev" | "prod";

export interface StackOutputs {
  UserPoolId: string;
  UserPoolClientId: string;
  TableName: string;
  AuditTableName: string;
  WebUrl: string;
  SubmissionsBucket: string;
  /** API Gateway の既定エンドポイント（E2E で、CloudFront を通らない要求が拒否されることを確かめる。§17.4） */
  ApiEndpoint: string;
}

export interface Context {
  env: EnvName;
  region: string;
  outputs: StackOutputs;
  /** 変更操作は監査ログに記録する。実行者は CLI を実行した IAM のプリンシパル（docs/design.md §14.4） */
  deps: AuditedUserDeps;
  s3: S3Client;
}

/** スタック名はどのアカウントでも同じ。環境は AWS アカウント（認証情報）で分ける */
export const STACK_NAME = "Provenix";

const OUTPUT_KEYS = [
  "UserPoolId",
  "UserPoolClientId",
  "TableName",
  "AuditTableName",
  "WebUrl",
  "SubmissionsBucket",
  "ApiEndpoint",
] as const;

/**
 * スタックの出力を読み、--env と同じ環境のスタックか確かめる。スタック名が環境で変わらないため、
 * 認証情報のアカウントを取り違えると、別の環境を操作してしまう（例: --env dev で prod のアカウント）
 */
export function readStackOutputs(
  list: readonly { OutputKey?: string; OutputValue?: string }[],
  env: EnvName,
): StackOutputs {
  const raw = Object.fromEntries(list.map((o) => [o.OutputKey ?? "", o.OutputValue ?? ""]));
  for (const key of [...OUTPUT_KEYS, "EnvName"] as const) {
    if (!raw[key]) {
      // 新しい出力（例: Step 7-2 の AuditTableName）を CLI が先に使うと起きる
      throw new Error(
        `スタック ${STACK_NAME} に出力 ${key} がありません。CLI より古いスタックの可能性があります。先に ${env} にデプロイしてください`,
      );
    }
  }
  if (raw.EnvName !== env) {
    throw new Error(
      `--env は ${env} ですが、認証情報のアカウントのスタックは ${raw.EnvName} です。AWS_PROFILE などの認証情報を確かめてください`,
    );
  }
  return Object.fromEntries(OUTPUT_KEYS.map((k) => [k, raw[k]])) as unknown as StackOutputs;
}

/**
 * デプロイ済みスタックの出力（User Pool ID 等）を取得して AWS クライアントを組み立てる。
 * 認証情報は通常の AWS SDK の解決順（AWS_PROFILE / SSO / 環境変数）に従う。
 */
export async function createContext(env: string): Promise<Context> {
  if (env !== "dev" && env !== "prod") {
    throw new Error(`--env は dev または prod を指定してください: ${env}`);
  }
  // CDK 側（packages/infra/bin/app.ts）と同じ解決方法にそろえる
  const region = process.env.PROVENIX_REGION ?? "ap-northeast-1";
  const cfn = new CloudFormationClient({ region });
  const res = await cfn
    .send(new DescribeStacksCommand({ StackName: STACK_NAME }))
    .catch((e: unknown) => {
      if (e instanceof Error && e.name === "ValidationError" && /does not exist/.test(e.message)) {
        throw new Error(
          `認証情報のアカウント（リージョン ${region}）にスタック ${STACK_NAME} がありません。AWS_PROFILE などの認証情報と PROVENIX_REGION を確かめてください`,
        );
      }
      throw e;
    });
  const outputs = readStackOutputs(res.Stacks?.[0]?.Outputs ?? [], env);

  const identity = await new STSClient({ region }).send(new GetCallerIdentityCommand({}));
  if (!identity.Arn) throw new Error("実行者（IAM のプリンシパル）を取得できませんでした");

  return {
    env,
    region,
    outputs,
    deps: {
      cognito: new CognitoIdentityProviderClient({ region }),
      ddb: DynamoDBDocumentClient.from(new DynamoDBClient({ region })),
      userPoolId: outputs.UserPoolId,
      tableName: outputs.TableName,
      auditTableName: outputs.AuditTableName,
      actor: { type: "iam", arn: identity.Arn },
    },
    s3: new S3Client({ region }),
  };
}
