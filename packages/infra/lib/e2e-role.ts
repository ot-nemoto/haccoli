import type { aws_cognito as cognito, aws_s3 as s3 } from "aws-cdk-lib";
import { type aws_dynamodb as dynamodb, aws_iam as iam, Stack } from "aws-cdk-lib";
import { Construct } from "constructs";

export interface E2eRoleProps {
  /** OIDC トークンの sub の接頭辞（CiStack の subjectPrefixes と同じもの） */
  subjectPrefixes: string[];
  userPool: cognito.IUserPool;
  table: dynamodb.ITableV2;
  auditTable: dynamodb.ITableV2;
  submissions: s3.IBucket;
}

/**
 * GitHub Actions から E2E（packages/e2e）を流すための IAM ロール。**dev だけに作る**（ProvenixStack）。
 *
 * 信頼するのは、デプロイ用のロール（CiStack）と同じく GitHub の Environment `dev` からの OIDC だけ。
 * OIDC プロバイダは Provenix-ci か、アカウントに前からあるものを使う（1 アカウントに 1 つで、ARN は決まっている）。
 * ロール名は .github/workflows/e2e.yml が参照するため変えない。
 * 権限は、E2E の準備と後片付け（packages/e2e/src/fixture.ts、admin-cli の context・testing）が使うものだけ
 */
export class E2eRole extends Construct {
  constructor(scope: Construct, id: string, props: E2eRoleProps) {
    super(scope, id);
    const { partition, account, region, stackName } = Stack.of(this);
    const issuer = "token.actions.githubusercontent.com";

    const role = new iam.Role(this, "Role", {
      roleName: "provenix-github-e2e",
      description: "GitHub Actions E2E role for provenix dev",
      assumedBy: new iam.WebIdentityPrincipal(
        `arn:${partition}:iam::${account}:oidc-provider/${issuer}`,
        {
          StringEquals: {
            [`${issuer}:aud`]: "sts.amazonaws.com",
            [`${issuer}:sub`]: props.subjectPrefixes.map((p) => `${p}:environment:dev`),
          },
        },
      ),
    });
    const allow = (actions: string[], resources: string[]) =>
      role.addToPolicy(new iam.PolicyStatement({ actions, resources }));

    // 接続先（スタックの Outputs）を読む。末尾はスタックごとの ID（名前で呼ぶため、ID までは絞らない）
    allow(
      ["cloudformation:DescribeStacks"],
      [`arn:${partition}:cloudformation:${region}:${account}:stack/${stackName}/*`],
    );
    // 業務データ: 課題・利用者・受験・採点・ログインのセッションを作り、終わったら消す
    allow(
      [
        "dynamodb:GetItem",
        "dynamodb:Query",
        "dynamodb:Scan",
        "dynamodb:PutItem",
        "dynamodb:UpdateItem",
        "dynamodb:DeleteItem",
        "dynamodb:BatchWriteItem",
        "dynamodb:ConditionCheckItem",
      ],
      [
        props.table.tableArn,
        `${props.table.tableArn}/index/GSI1`,
        `${props.table.tableArn}/index/GSI2`,
      ],
    );
    // 監査ログ: 記録と一覧。削除は、E2E が書いた「結果不明」の記録を消すため（admin-cli の deleteE2eAudit）
    allow(
      ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query", "dynamodb:DeleteItem"],
      [props.auditTable.tableArn],
    );
    // 利用者の登録・削除と、ロールのグループの操作
    allow(
      [
        "cognito-idp:AdminCreateUser",
        "cognito-idp:AdminSetUserPassword",
        "cognito-idp:AdminDeleteUser",
        "cognito-idp:AdminAddUserToGroup",
        "cognito-idp:AdminRemoveUserFromGroup",
        "cognito-idp:AdminListGroupsForUser",
      ],
      [props.userPool.userPoolArn],
    );
    // 候補者の提出ファイルを、旧版も含めて消す（中身は読まない）
    allow(["s3:ListBucketVersions"], [props.submissions.bucketArn]);
    allow(["s3:DeleteObjectVersion"], [props.submissions.arnForObjects("attempts/*")]);
  }
}
