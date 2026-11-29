import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, RemovalPolicy } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CiStack } from "../lib/ci-stack.js";
import { loadConfig } from "../lib/config.js";
import { HaccoliStack } from "../lib/haccoli-stack.js";

/**
 * セキュリティ・データ保全に関わる設定（docs/design.md §4.2・§6.2・§10）。
 * prod でだけ有効になる設定は、prod の設定（loadConfig）で合成して確かめる
 */
const ACCOUNT = "123456789012";
const env = { account: ACCOUNT, region: "ap-northeast-1" };

// loadConfig は環境変数も読む。デプロイ用に export したままでも結果が変わらないよう、外して実行する
const ENV_KEYS = [
  "HACCOLI_FROM_EMAIL",
  "HACCOLI_ALARM_EMAIL",
  "HACCOLI_SES_VERIFIED_DOMAIN",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const tempDirs: string[] = [];

function synth(envName: "dev" | "prod"): Template {
  const distDir = mkdtempSync(join(tmpdir(), "haccoli-web-"));
  tempDirs.push(distDir);
  writeFileSync(join(distDir, "index.html"), "<!doctype html>");
  const ctx: Record<string, string> = {
    env: envName,
    fromEmail: "no-reply@example.com",
    alarmEmail: "ops@example.com",
  };
  const config = loadConfig((key) => ctx[key]);
  return Template.fromStack(
    new HaccoliStack(new App(), "Haccoli", { env, webDistDir: distDir, config }),
  );
}

let dev: Template;
let prod: Template;
beforeAll(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  dev = synth("dev");
  prod = synth("prod");
}, 120_000);
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const resourcesOf = (t: Template, type: string) => Object.values(t.findResources(type));
/** 業務データと監査ログの 2 つ（型が変わって見つからなくなったら、確かめずに通らないよう落とす） */
const tablesOf = (t: Template) => {
  const tables = resourcesOf(t, "AWS::DynamoDB::GlobalTable");
  expect(tables).toHaveLength(2);
  return tables;
};
const submissionsBucketOf = (t: Template) => {
  const [bucket] = resourcesOf(t, "AWS::S3::Bucket").filter(
    (b) => b.Properties.BucketName === `haccoli-submissions-${ACCOUNT}`,
  );
  if (!bucket) throw new Error("提出ファイルのバケットがありません");
  return bucket;
};

describe("prod の保護（データを消さない）", () => {
  it("loadConfig は prod で RETAIN、dev で DESTROY を返す", () => {
    const base = { fromEmail: "a@example.com", alarmEmail: "ops@example.com" };
    const get = (values: Record<string, string>) => (key: string) => values[key];
    expect(loadConfig(get({ ...base, env: "prod" })).removalPolicy).toBe(RemovalPolicy.RETAIN);
    expect(loadConfig(get({ ...base, env: "dev" })).removalPolicy).toBe(RemovalPolicy.DESTROY);
  });

  it("prod は User Pool・業務データ・監査ログのテーブルに削除保護を付け、スタックを消しても残す", () => {
    const [pool] = resourcesOf(prod, "AWS::Cognito::UserPool");
    expect(pool?.Properties.DeletionProtection).toBe("ACTIVE");
    expect(pool?.DeletionPolicy).toBe("Retain");
    const tables = tablesOf(prod);
    expect(tables.map((t) => t.Properties.TableName).sort()).toEqual(["haccoli", "haccoli-audit"]);
    for (const table of tables) {
      expect(table.Properties.Replicas[0].DeletionProtectionEnabled).toBe(true);
      expect(table.DeletionPolicy).toBe("Retain");
    }
  });

  it("prod は提出ファイルのバケットを残し、中身を自動で消さない（自動削除は Web のバケットだけ）", () => {
    const bucket = submissionsBucketOf(prod);
    expect(bucket.DeletionPolicy).toBe("Retain");
    const autoDeletes = resourcesOf(prod, "Custom::S3AutoDeleteObjects");
    expect(autoDeletes).toHaveLength(1);
    expect(JSON.stringify(autoDeletes)).not.toContain("Submissions");
  });

  it("dev は作り直せるよう、削除保護を付けず、提出ファイルも自動で消す", () => {
    const [pool] = resourcesOf(dev, "AWS::Cognito::UserPool");
    expect(pool?.Properties.DeletionProtection).toBe("INACTIVE");
    for (const table of tablesOf(dev)) {
      expect(table.Properties.Replicas[0].DeletionProtectionEnabled).toBe(false);
      expect(table.DeletionPolicy).toBe("Delete");
    }
    expect(submissionsBucketOf(dev).DeletionPolicy).toBe("Delete");
    expect(resourcesOf(dev, "Custom::S3AutoDeleteObjects")).toHaveLength(2);
  });

  it("業務データ・監査ログのテーブルは PITR を有効にする", () => {
    for (const t of [dev, prod]) {
      for (const table of tablesOf(t)) {
        expect(
          table.Properties.Replicas[0].PointInTimeRecoverySpecification?.PointInTimeRecoveryEnabled,
        ).toBe(true);
      }
    }
  });
});

describe("Cognito（docs/design.md §4.2）", () => {
  it("管理者だけが利用者を作り、アカウント回復はなく、最初の認証要素はメールの OTP（とパスワード）", () => {
    prod.hasResourceProperties("AWS::Cognito::UserPool", {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      AccountRecoverySetting: { RecoveryMechanisms: [{ Name: "admin_only", Priority: 1 }] },
      UserPoolTier: "ESSENTIALS",
      MfaConfiguration: "OFF",
      UsernameConfiguration: { CaseSensitive: false },
    });
    const factors: string[] =
      resourcesOf(prod, "AWS::Cognito::UserPool")[0]?.Properties.Policies.SignInPolicy
        .AllowedFirstAuthFactors ?? [];
    // PASSWORD は Cognito の仕様上外せない（登録時に誰にも知らせないランダム値を設定する）
    expect([...factors].sort()).toEqual(["EMAIL_OTP", "PASSWORD"]);
  });

  it("アプリクライアントは USER_AUTH（と CDK が付けるリフレッシュ）だけを許可し、存在を明かさない", () => {
    const clients = resourcesOf(prod, "AWS::Cognito::UserPoolClient");
    expect(clients).toHaveLength(1);
    const p = clients[0]?.Properties;
    // USER_PASSWORD_AUTH・USER_SRP_AUTH・ADMIN_USER_PASSWORD_AUTH などを足したら落ちる
    expect([...p.ExplicitAuthFlows].sort()).toEqual([
      "ALLOW_REFRESH_TOKEN_AUTH",
      "ALLOW_USER_AUTH",
    ]);
    expect(p.PreventUserExistenceErrors).toBe("ENABLED");
    expect(p.GenerateSecret).toBe(false);
    expect(p.EnableTokenRevocation).toBe(true);
  });

  it("トークンはどれも 60 分で、利用者は自分の属性（氏名など）を書き換えられない", () => {
    const p = resourcesOf(prod, "AWS::Cognito::UserPoolClient")[0]?.Properties;
    expect(p.TokenValidityUnits).toEqual({
      AccessToken: "minutes",
      IdToken: "minutes",
      RefreshToken: "minutes",
    });
    expect([p.AccessTokenValidity, p.IdTokenValidity, p.RefreshTokenValidity]).toEqual([
      60, 60, 60,
    ]);
    expect(p.WriteAttributes).toEqual([]);
  });
});

describe("CloudFront のセキュリティヘッダー（docs/design.md §10）", () => {
  const policyOf = (t: Template) => {
    const policies = resourcesOf(t, "AWS::CloudFront::ResponseHeadersPolicy");
    expect(policies).toHaveLength(1);
    return policies[0]?.Properties.ResponseHeadersPolicyConfig.SecurityHeadersConfig;
  };

  it("CSP は決めた内容のとおり（緩める・足すと落ちる）", () => {
    const csp: string = policyOf(prod).ContentSecurityPolicy.ContentSecurityPolicy;
    const directives = csp.split("; ");
    expect(directives.filter((d) => !d.startsWith("connect-src"))).toEqual([
      "default-src 'self'",
      "img-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ]);
    // 接続先は自分・Cognito・提出ファイルのバケットだけ
    expect(directives.find((d) => d.startsWith("connect-src"))).toBe(
      `connect-src 'self' https://cognito-idp.ap-northeast-1.amazonaws.com https://haccoli-submissions-${ACCOUNT}.s3.ap-northeast-1.amazonaws.com`,
    );
    expect(csp).not.toMatch(/unsafe-eval|\*/);
  });

  it("HSTS・nosniff・フレームの禁止・リファラーの制限を、上書きして付ける", () => {
    const h = policyOf(prod);
    expect(h.StrictTransportSecurity).toEqual({
      AccessControlMaxAgeSec: 365 * 24 * 60 * 60,
      IncludeSubdomains: true,
      Override: true,
    });
    expect(h.ContentTypeOptions).toEqual({ Override: true });
    expect(h.FrameOptions).toEqual({ FrameOption: "DENY", Override: true });
    expect(h.ReferrerPolicy).toEqual({
      ReferrerPolicy: "strict-origin-when-cross-origin",
      Override: true,
    });
    expect(h.ContentSecurityPolicy.Override).toBe(true);
  });

  it("画面（既定のビヘイビア）と /api/* の両方に、同じヘッダーのポリシーを付け、HTTPS だけで受ける", () => {
    const [dist] = resourcesOf(prod, "AWS::CloudFront::Distribution");
    const config = dist?.Properties.DistributionConfig;
    const [policyId] = Object.keys(prod.findResources("AWS::CloudFront::ResponseHeadersPolicy"));
    const behaviors = [config.DefaultCacheBehavior, ...config.CacheBehaviors];
    expect(behaviors).toHaveLength(2);
    for (const b of behaviors) {
      expect(b.ResponseHeadersPolicyId).toEqual({ Ref: policyId });
      expect(["redirect-to-https", "https-only"]).toContain(b.ViewerProtocolPolicy);
    }
  });
});

describe("提出ファイルの CORS（docs/design.md §6.2）", () => {
  const originsOf = (t: Template) =>
    submissionsBucketOf(t).Properties.CorsConfiguration.CorsRules.flatMap(
      (r: { AllowedOrigins: unknown[] }) => r.AllowedOrigins,
    );
  const cloudFrontOrigin = {
    "Fn::Join": [
      "",
      ["https://", { "Fn::GetAtt": [Match.stringLikeRegexp("^WebDistribution"), "DomainName"] }],
    ],
  };

  it("prod は CloudFront のドメインだけで、localhost を含まない", () => {
    const origins = originsOf(prod);
    expect(origins).toHaveLength(1);
    expect(JSON.stringify(origins)).not.toContain("localhost");
    prod.hasResourceProperties("AWS::S3::Bucket", {
      BucketName: `haccoli-submissions-${ACCOUNT}`,
      CorsConfiguration: { CorsRules: [Match.objectLike({ AllowedOrigins: [cloudFrontOrigin] })] },
    });
  });

  it("dev は CloudFront のドメインと、ローカル開発（vite）の localhost:5173", () => {
    dev.hasResourceProperties("AWS::S3::Bucket", {
      BucketName: `haccoli-submissions-${ACCOUNT}`,
      CorsConfiguration: {
        CorsRules: [
          Match.objectLike({ AllowedOrigins: [cloudFrontOrigin, "http://localhost:5173"] }),
        ],
      },
    });
  });
});

describe("CI のデプロイ用ロール", () => {
  const ci = (envName: "dev" | "prod") =>
    Template.fromStack(
      new CiStack(new App(), "Haccoli-ci", {
        env,
        envName,
        subjectPrefixes: ["repo:owner/repo", "repo:owner@1/repo@2"],
        existingOidcProviderArn: `arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`,
      }),
    );

  it("権限は CDK のブートストラップのロールへの AssumeRole だけ（管理ポリシーもなし）", () => {
    const t = ci("prod");
    const policies = resourcesOf(t, "AWS::IAM::Policy");
    expect(policies).toHaveLength(1);
    expect(policies[0]?.Properties.PolicyDocument.Statement).toEqual([
      {
        Action: "sts:AssumeRole",
        Effect: "Allow",
        Resource: {
          "Fn::Join": [
            "",
            ["arn:", { Ref: "AWS::Partition" }, `:iam::${ACCOUNT}:role/cdk-hnb659fds-*`],
          ],
        },
      },
    ]);
    const roles = resourcesOf(t, "AWS::IAM::Role");
    expect(roles).toHaveLength(1);
    expect(roles[0]?.Properties.ManagedPolicyArns).toBeUndefined();
    expect(roles[0]?.Properties.Policies).toBeUndefined();
  });

  it("信頼するのは、この環境の GitHub の Environment からの OIDC トークンだけ", () => {
    const [role] = resourcesOf(ci("prod"), "AWS::IAM::Role");
    const statements = role?.Properties.AssumeRolePolicyDocument.Statement;
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatchObject({
      Action: "sts:AssumeRoleWithWebIdentity",
      Effect: "Allow",
      Principal: {
        Federated: `arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`,
      },
      Condition: {
        StringEquals: {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": [
            "repo:owner/repo:environment:prod",
            "repo:owner@1/repo@2:environment:prod",
          ],
        },
      },
    });
    // StringLike などで条件を緩めていない
    expect(Object.keys(statements[0].Condition)).toEqual(["StringEquals"]);
  });
});
