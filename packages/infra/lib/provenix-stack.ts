import {
  CfnOutput,
  Stack,
  type StackProps,
  aws_secretsmanager as secretsmanager,
} from "aws-cdk-lib";
import type { Construct } from "constructs";
import { Api, ORIGIN_HEADER } from "./api.js";
import { Auth } from "./auth.js";
import type { EnvConfig } from "./config.js";
import { Data } from "./data.js";
import { E2eRole } from "./e2e-role.js";
import { Monitoring } from "./monitoring.js";
import { Storage, submissionsBucketName } from "./storage.js";
import { Web } from "./web.js";

export interface ProvenixStackProps extends StackProps {
  config: EnvConfig;
  webDistDir: string;
  /** GitHub Actions の OIDC トークンの sub の接頭辞。指定すると、dev に E2E 用のロールを作る（e2e-role.ts） */
  githubSubjectPrefixes?: string[];
}

/**
 * MVP は 1 環境 1 スタック（スタック間参照の煩雑さを避ける）。環境は AWS アカウントで分け、
 * スタック名（Provenix）とリソース名はどのアカウントでも同じにする。
 * 出力名は admin-cli が参照するため変更しないこと。
 */
export class ProvenixStack extends Stack {
  constructor(scope: Construct, id: string, props: ProvenixStackProps) {
    super(scope, id, props);

    const auth = new Auth(this, "Auth", props.config);
    const data = new Data(this, "Data", props.config);
    // CloudFront を通った要求だけを API が受け付けるための秘密のヘッダーの値（docs/design.md §17.4）。
    // 1 度だけ作り、デプロイのたびには変わらない
    const originSecret = new secretsmanager.Secret(this, "OriginSecret", {
      description: "provenix: CloudFront から API へ付ける秘密のヘッダーの値",
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      removalPolicy: props.config.removalPolicy,
    });
    const api = new Api(this, "Api", {
      config: props.config,
      userPool: auth.userPool,
      webClient: auth.webClient,
      table: data.table,
      auditTable: data.auditTable,
      submissionsBucketName: submissionsBucketName(this),
      originSecret,
    });
    const web = new Web(this, "Web", {
      distDir: props.webDistDir,
      // 画面は Cognito を直接呼ばない（ログインは API 経由。§17.9）。提出ファイルはブラウザから S3 へ直接送る
      connectSources: [Storage.endpoint(this)],
      apiOriginDomain: api.originDomain,
      originHeaders: { [ORIGIN_HEADER]: originSecret.secretValue.unsafeUnwrap() },
    });

    const webOrigin = `https://${web.distribution.distributionDomainName}`;
    const storage = new Storage(this, "Storage", {
      config: props.config,
      // dev はローカル開発（vite）からのアップロードも許可する
      allowedOrigins:
        props.config.envName === "dev" ? [webOrigin, "http://localhost:5173"] : [webOrigin],
    });

    // 監視は prod のみ（dev は CloudWatch Logs で確認する。docs/design.md §10）
    if (props.config.envName === "prod") {
      if (!props.config.alarmEmail) throw new Error("prod には alarmEmail が必要です");
      new Monitoring(this, "Monitoring", {
        alarmEmail: props.config.alarmEmail,
        httpApi: api.httpApi,
        apiFunction: api.handler,
        adminFunction: api.adminHandler,
      });
    }

    // E2E は dev だけに流す。prod にはロールを作らない
    if (props.config.envName === "dev" && props.githubSubjectPrefixes) {
      new E2eRole(this, "E2e", {
        subjectPrefixes: props.githubSubjectPrefixes,
        userPool: auth.userPool,
        table: data.table,
        auditTable: data.auditTable,
        submissions: storage.submissions,
      });
    }

    new CfnOutput(this, "UserPoolId", { value: auth.userPool.userPoolId });
    new CfnOutput(this, "UserPoolClientId", { value: auth.webClient.userPoolClientId });
    new CfnOutput(this, "TableName", { value: data.table.tableName });
    new CfnOutput(this, "AuditTableName", { value: data.auditTable.tableName });
    new CfnOutput(this, "ApiFunctionName", { value: api.handler.functionName });
    new CfnOutput(this, "AdminApiFunctionName", { value: api.adminHandler.functionName });
    new CfnOutput(this, "ExpireFunctionName", { value: api.expireFunction.functionName });
    new CfnOutput(this, "SubmissionsBucket", { value: storage.submissions.bucketName });
    new CfnOutput(this, "WebUrl", { value: webOrigin });
    // API Gateway の既定エンドポイント。CloudFront を通らない要求が拒否されることを E2E で確かめる（§17.4）
    new CfnOutput(this, "ApiEndpoint", { value: api.httpApi.apiEndpoint });
    // スタック名はどのアカウントでも同じなので、CLI・E2E はこの出力で環境を取り違えていないか確かめる
    new CfnOutput(this, "EnvName", { value: props.config.envName });
  }
}
