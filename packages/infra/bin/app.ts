import { fileURLToPath } from "node:url";
import { App, Tags } from "aws-cdk-lib";
import { CiStack } from "../lib/ci-stack.js";
import { loadAccount, loadConfig, loadEnvName } from "../lib/config.js";
import { ProvenixStack } from "../lib/provenix-stack.js";

const app = new App();
const ctx = (key: string) => app.node.tryGetContext(key);
const envName = loadEnvName(ctx);

const env = {
  // 認証情報のアカウント（CDK_DEFAULT_ACCOUNT）ではなく、指定したアカウントに固定する。違えば CDK が拒む
  account: loadAccount(ctx),
  // CDK CLI が注入する既定リージョン（未設定時は us-east-1）に左右されないよう明示する
  region: process.env.PROVENIX_REGION ?? "ap-northeast-1",
};

// GitHub Actions の OIDC トークンの sub の接頭辞。
// 従来形式と immutable subject 形式（リポジトリ設定で有効）の両方を許可する
const subjectPrefixes = [
  `repo:${(ctx("githubRepo") as string | undefined) ?? "ot-nemoto/provenix"}`,
  (ctx("githubSubjectPrefix") as string | undefined) ??
    "repo:ot-nemoto@41175383/provenix@1464083865",
];

let stack: ProvenixStack | CiStack;
if (ctx("ci") === "true" || ctx("ci") === true) {
  // GitHub Actions 用デプロイロール（-c ci=true のときのみ。初回に管理者が手動デプロイ）
  stack = new CiStack(app, "Provenix-ci", {
    env,
    envName,
    subjectPrefixes,
    existingOidcProviderArn: ctx("oidcProviderArn") as string | undefined,
  });
} else {
  const config = loadConfig(ctx);
  stack = new ProvenixStack(app, "Provenix", {
    env,
    config,
    webDistDir: fileURLToPath(new URL("../../web/dist", import.meta.url)),
    githubSubjectPrefixes: subjectPrefixes,
  });
}

Tags.of(stack).add("app", "provenix");
Tags.of(stack).add("env", envName);
