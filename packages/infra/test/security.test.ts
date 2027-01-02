import { RemovalPolicy } from "aws-cdk-lib";
import { Match, type Template } from "aws-cdk-lib/assertions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CiStack } from "../lib/ci-stack.js";
import { loadConfig } from "../lib/config.js";
import { ProvenixStack } from "../lib/provenix-stack.js";
import { synthTemplate } from "./synth.js";

/**
 * セキュリティ・データ保全に関わる設定（docs/design.md §4.2・§6.2・§10）。
 * prod でだけ有効になる設定は、prod の設定（loadConfig）で合成して確かめる
 */
const ACCOUNT = "123456789012";
const env = { account: ACCOUNT, region: "ap-northeast-1" };

// loadConfig は環境変数も読む。デプロイ用に export したままでも結果が変わらないよう、外して実行する
const ENV_KEYS = [
  "PROVENIX_FROM_EMAIL",
  "PROVENIX_ALARM_EMAIL",
  "PROVENIX_SES_VERIFIED_DOMAIN",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

function synth(envName: "dev" | "prod"): Template {
  const ctx: Record<string, string> = {
    env: envName,
    fromEmail: "no-reply@example.com",
    alarmEmail: "ops@example.com",
  };
  const config = loadConfig((key) => ctx[key]);
  return synthTemplate(
    (app, webDistDir) =>
      new ProvenixStack(app, "Provenix", {
        env,
        webDistDir,
        config,
        githubSubjectPrefixes: ["repo:owner/repo", "repo:owner@1/repo@2"],
      }),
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
    (b) => b.Properties.BucketName === `provenix-submissions-${ACCOUNT}`,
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
    expect(tables.map((t) => t.Properties.TableName).sort()).toEqual([
      "provenix",
      "provenix-audit",
    ]);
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

  it("アクセス・ID トークンは 60 分、リフレッシュトークンは 8 時間で、利用者は自分の属性（氏名など）を書き換えられない", () => {
    const p = resourcesOf(prod, "AWS::Cognito::UserPoolClient")[0]?.Properties;
    expect(p.TokenValidityUnits).toEqual({
      AccessToken: "minutes",
      IdToken: "minutes",
      RefreshToken: "minutes",
    });
    // リフレッシュトークンの期限が、ログインから再ログインまでの上限（docs/design.md §4.2）
    expect([p.AccessTokenValidity, p.IdTokenValidity, p.RefreshTokenValidity]).toEqual([
      60, 60, 480,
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
    // 接続先は自分と提出ファイルのバケットだけ（画面は Cognito を直接呼ばない。docs/design.md §17.9）
    expect(directives.find((d) => d.startsWith("connect-src"))).toBe(
      `connect-src 'self' https://provenix-submissions-${ACCOUNT}.s3.ap-northeast-1.amazonaws.com`,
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
      BucketName: `provenix-submissions-${ACCOUNT}`,
      CorsConfiguration: { CorsRules: [Match.objectLike({ AllowedOrigins: [cloudFrontOrigin] })] },
    });
  });

  it("dev は CloudFront のドメインと、ローカル開発（vite）の localhost:5173", () => {
    dev.hasResourceProperties("AWS::S3::Bucket", {
      BucketName: `provenix-submissions-${ACCOUNT}`,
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
    synthTemplate(
      (app) =>
        new CiStack(app, "Provenix-ci", {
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

describe("E2E 用のロール（GitHub Actions。README の「E2E テスト」）", () => {
  const e2eRoles = (t: Template) =>
    resourcesOf(t, "AWS::IAM::Role").filter((r) => r.Properties.RoleName === "provenix-github-e2e");

  it("dev だけに作り、prod には作らない（GitHub の OIDC を信頼するロールが 1 つもない）", () => {
    expect(e2eRoles(dev)).toHaveLength(1);
    expect(e2eRoles(prod)).toHaveLength(0);
    expect(JSON.stringify(resourcesOf(prod, "AWS::IAM::Role"))).not.toContain(
      "AssumeRoleWithWebIdentity",
    );
  });

  it("信頼するのは、GitHub の Environment dev からの OIDC トークンだけ", () => {
    const role = e2eRoles(dev)[0];
    const statements = role?.Properties.AssumeRolePolicyDocument.Statement;
    expect(statements).toHaveLength(1);
    expect(statements[0].Action).toBe("sts:AssumeRoleWithWebIdentity");
    expect(statements[0].Condition).toEqual({
      StringEquals: {
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
        "token.actions.githubusercontent.com:sub": [
          "repo:owner/repo:environment:dev",
          "repo:owner@1/repo@2:environment:dev",
        ],
      },
    });
    expect(role?.Properties.ManagedPolicyArns).toBeUndefined();
    expect(role?.Properties.Policies).toBeUndefined();
  });

  it("権限は E2E の準備と後片付けに使う操作だけで、対象をこのスタックのリソースに絞る", () => {
    const policies = resourcesOf(dev, "AWS::IAM::Policy").filter((p) =>
      String(p.Properties.PolicyName).startsWith("E2e"),
    );
    expect(policies).toHaveLength(1);
    const statements = policies[0]?.Properties.PolicyDocument.Statement as {
      Action: string | string[];
      Effect: string;
      Resource: unknown;
    }[];
    expect(statements.map((s) => [s.Effect, [s.Action].flat()])).toEqual([
      ["Allow", ["cloudformation:DescribeStacks"]],
      [
        "Allow",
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
      ],
      [
        "Allow",
        ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query", "dynamodb:DeleteItem"],
      ],
      [
        "Allow",
        [
          "cognito-idp:AdminCreateUser",
          "cognito-idp:AdminSetUserPassword",
          "cognito-idp:AdminDeleteUser",
          "cognito-idp:AdminAddUserToGroup",
          "cognito-idp:AdminRemoveUserFromGroup",
          "cognito-idp:AdminListGroupsForUser",
        ],
      ],
      ["Allow", ["s3:ListBucketVersions"]],
      ["Allow", ["s3:DeleteObjectVersion"]],
    ]);
    const [stack, ...rest] = statements;
    expect(JSON.stringify(stack?.Resource)).toContain(
      `:cloudformation:ap-northeast-1:${ACCOUNT}:stack/Provenix/*`,
    );
    for (const s of rest) {
      // ほかは、このスタックのリソースの参照（GetAtt・それを含む Join）だけ
      for (const r of [s.Resource].flat()) expect(JSON.stringify(r)).toContain("Fn::GetAtt");
    }
  });
});

describe("候補者・採点者の API と期限処理の Lambda の権限（足していないことも確かめる）", () => {
  /** PolicyName の先頭で選んだ、Lambda の実行ロールのポリシーの Statement */
  const statementsOf = (t: Template, prefix: string) => {
    const policies = Object.values(t.findResources("AWS::IAM::Policy")).filter((p) =>
      String(p.Properties.PolicyName).startsWith(prefix),
    );
    expect(policies).toHaveLength(1);
    return policies[0]?.Properties.PolicyDocument.Statement;
  };
  const dataTable = (t: Template) => {
    const [id] = Object.keys(t.findResources("AWS::DynamoDB::GlobalTable")).filter((k) =>
      k.startsWith("DataTable"),
    );
    return { "Fn::GetAtt": [id, "Arn"] };
  };
  const index = (t: Template, name: string) => ({
    "Fn::Join": ["", [dataTable(t), `/index/${name}`]],
  });

  it("API の Lambda は、業務データのテーブル（と GSI1）の 5 操作、セッションの削除、GSI2 の Query、提出ファイルの 3 操作だけ", () => {
    expect(statementsOf(prod, "ApiHandler")).toEqual([
      {
        Action: [
          "dynamodb:GetItem",
          "dynamodb:Query",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:ConditionCheckItem",
        ],
        Effect: "Allow",
        Resource: [dataTable(prod), index(prod, "GSI1")],
      },
      // ログインのセッションだけ消せる（docs/design.md §17.3）。業務データは消せない
      {
        Action: "dynamodb:DeleteItem",
        Condition: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["SESSION#*"] } },
        Effect: "Allow",
        Resource: dataTable(prod),
      },
      // 採点者の受験の一覧（docs/design.md §15.6）。Scan は与えない
      { Action: "dynamodb:Query", Effect: "Allow", Resource: index(prod, "GSI2") },
      {
        Action: ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
        Effect: "Allow",
        Resource: {
          "Fn::Join": [
            "",
            ["arn:", { Ref: "AWS::Partition" }, `:s3:::provenix-submissions-${ACCOUNT}/attempts/*`],
          ],
        },
      },
    ]);
  });

  it("期限処理の Lambda は、業務データのテーブルと GSI2 の Query・UpdateItem だけ", () => {
    expect(statementsOf(prod, "ApiExpire")).toEqual([
      {
        Action: ["dynamodb:Query", "dynamodb:UpdateItem"],
        Effect: "Allow",
        Resource: [dataTable(prod), index(prod, "GSI2")],
      },
    ]);
  });
});

describe("API の認証（docs/design.md §17.4・§17.5）", () => {
  it("CloudFront は /api/* のオリジンに秘密のヘッダーを付け、値は Secrets Manager から入れる（テンプレートに値そのものを書かない）", () => {
    const [dist] = resourcesOf(prod, "AWS::CloudFront::Distribution");
    const origins: {
      Id: string;
      OriginCustomHeaders?: { HeaderName: string; HeaderValue: unknown }[];
    }[] = dist?.Properties.DistributionConfig.Origins;
    const withHeader = origins.filter((o) => o.OriginCustomHeaders);
    expect(withHeader).toHaveLength(1);
    expect(withHeader[0]?.OriginCustomHeaders).toHaveLength(1);
    const header = withHeader[0]?.OriginCustomHeaders?.[0];
    expect(header?.HeaderName).toBe("X-Provenix-Origin");
    const [secretId] = Object.keys(prod.findResources("AWS::SecretsManager::Secret"));
    expect(JSON.stringify(header?.HeaderValue)).toContain("{{resolve:secretsmanager:");
    expect(JSON.stringify(header?.HeaderValue)).toContain(secretId);
    // 2 つの API の Lambda にも、同じシークレットの値を渡す
    const functions = resourcesOf(prod, "AWS::Lambda::Function").filter(
      (f) => f.Properties.Environment?.Variables?.ORIGIN_SECRET,
    );
    expect(functions).toHaveLength(2);
    for (const f of functions) {
      expect(f.Properties.Environment.Variables.ORIGIN_SECRET).toEqual(header?.HeaderValue);
    }
  });

  it("秘密のヘッダーの値は 1 度だけ作り、prod はスタックを消しても残す", () => {
    const secrets = resourcesOf(prod, "AWS::SecretsManager::Secret");
    expect(secrets).toHaveLength(1);
    expect(secrets[0]?.Properties.GenerateSecretString).toMatchObject({
      PasswordLength: 48,
      ExcludePunctuation: true,
    });
    expect(
      Object.values(prod.findResources("AWS::SecretsManager::Secret"))[0]?.DeletionPolicy,
    ).toBe("Retain");
  });

  it("業務データのテーブルは、ログインのセッションを ttl で消す（監査ログのテーブルには付けない）", () => {
    const tables = tablesOf(prod);
    const ttl = tables.map((t) => t.Properties.TimeToLiveSpecification);
    expect(ttl.filter(Boolean)).toEqual([{ AttributeName: "ttl", Enabled: true }]);
    const data = tables.find((t) => t.Properties.TableName === "provenix");
    expect(data?.Properties.TimeToLiveSpecification).toEqual({
      AttributeName: "ttl",
      Enabled: true,
    });
  });

  it("画面に配る実行時の設定（config.json）は無い（画面は Cognito を使わない）", () => {
    const deployments = resourcesOf(prod, "Custom::CDKBucketDeployment");
    expect(deployments).toHaveLength(1);
    expect(JSON.stringify(deployments[0]?.Properties)).not.toMatch(/userPoolClientId|config\.json/);
  });
});

describe("バケット（docs/design.md §6.2・§10）", () => {
  it("画面・提出ファイルの両方のバケットは、非公開・SSE-S3 で、SSL でない通信を拒否する", () => {
    for (const t of [dev, prod]) {
      const buckets = t.findResources("AWS::S3::Bucket");
      expect(Object.keys(buckets)).toHaveLength(2);
      const policies = resourcesOf(t, "AWS::S3::BucketPolicy");
      expect(policies).toHaveLength(2);
      for (const [id, bucket] of Object.entries(buckets)) {
        expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        });
        expect(bucket.Properties.BucketEncryption).toEqual({
          ServerSideEncryptionConfiguration: [
            { ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } },
          ],
        });
        const policy = policies.find((p) => p.Properties.Bucket.Ref === id);
        expect(policy?.Properties.PolicyDocument.Statement).toContainEqual({
          Action: "s3:*",
          Condition: { Bool: { "aws:SecureTransport": "false" } },
          Effect: "Deny",
          Principal: { AWS: "*" },
          Resource: [
            { "Fn::GetAtt": [id, "Arn"] },
            { "Fn::Join": ["", [{ "Fn::GetAtt": [id, "Arn"] }, "/*"]] },
          ],
        });
        // 誰でもに許可する Statement はない（Principal: "*"・{ AWS: "*" }・{ AWS: [..., "*"] }）
        for (const s of policy?.Properties.PolicyDocument.Statement ?? []) {
          if (s.Effect !== "Allow") continue;
          const p = s.Principal;
          const aws = typeof p === "object" && p !== null ? [p.AWS].flat() : [];
          expect(p === "*" || aws.includes("*"), JSON.stringify(s)).toBe(false);
        }
      }
    }
  });

  it.each([
    ["dev", () => dev],
    ["prod", () => prod],
  ])("%s の画面のバケットは CloudFront の OAC（SigV4 で常に署名）からだけ読む", (_, templateOf) => {
    const t = templateOf();
    const oacs = resourcesOf(t, "AWS::CloudFront::OriginAccessControl");
    expect(oacs).toHaveLength(1);
    expect(oacs[0]?.Properties.OriginAccessControlConfig).toMatchObject({
      OriginAccessControlOriginType: "s3",
      SigningBehavior: "always",
      SigningProtocol: "sigv4",
    });
    const [oacId] = Object.keys(t.findResources("AWS::CloudFront::OriginAccessControl"));
    const [dist] = resourcesOf(t, "AWS::CloudFront::Distribution");
    const s3Origins = dist?.Properties.DistributionConfig.Origins.filter(
      (o: { S3OriginConfig?: unknown }) => o.S3OriginConfig,
    );
    expect(s3Origins).toHaveLength(1);
    expect(s3Origins[0].OriginAccessControlId).toEqual({ "Fn::GetAtt": [oacId, "Id"] });
    // 公開の読み取り（OAI・誰でも）ではなく、このディストリビューションからの読み取りだけを許す
    const webPolicy = resourcesOf(t, "AWS::S3::BucketPolicy").find((p) =>
      JSON.stringify(p.Properties.Bucket).includes("WebBucket"),
    );
    const read = webPolicy?.Properties.PolicyDocument.Statement.find(
      (s: { Action: unknown }) => s.Action === "s3:GetObject",
    );
    expect(read?.Principal).toEqual({ Service: "cloudfront.amazonaws.com" });
    expect(JSON.stringify(read?.Condition)).toContain("AWS:SourceArn");
  });
});

describe("そのほかの設定（docs/design.md §6.2・§10）", () => {
  it("提出ファイルは版を残し、差し替え前の版は 30 日で消す。所有者はバケットの所有者に固定する", () => {
    const p = submissionsBucketOf(prod).Properties;
    expect(p.VersioningConfiguration).toEqual({ Status: "Enabled" });
    expect(p.LifecycleConfiguration).toEqual({
      Rules: [
        {
          AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
          ExpiredObjectDeleteMarker: true,
          NoncurrentVersionExpiration: { NoncurrentDays: 30 },
          Status: "Enabled",
        },
      ],
    });
    // ACL で他のアカウントに所有させない
    expect(p.OwnershipControls).toEqual({ Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }] });
  });

  it("期限処理は 1 時間ごとに期限処理の Lambda だけを起動し、そのロールは起動の権限だけ", () => {
    const schedules = resourcesOf(prod, "AWS::Scheduler::Schedule");
    expect(schedules).toHaveLength(1);
    const [fnId] = Object.keys(prod.findResources("AWS::Lambda::Function")).filter((k) =>
      k.startsWith("ApiExpire"),
    );
    const target = schedules[0]?.Properties.Target;
    expect(schedules[0]?.Properties).toMatchObject({
      ScheduleExpression: "rate(1 hour)",
      State: "ENABLED",
    });
    expect(target.Arn).toEqual({ "Fn::GetAtt": [fnId, "Arn"] });
    const roleId = target.RoleArn["Fn::GetAtt"][0];
    const policies = Object.values(prod.findResources("AWS::IAM::Policy")).filter((p) =>
      (p.Properties.Roles as unknown[]).some(
        (r) => JSON.stringify(r) === JSON.stringify({ Ref: roleId }),
      ),
    );
    expect(policies).toHaveLength(1);
    expect(policies[0]?.Properties.PolicyDocument.Statement).toEqual([
      {
        Action: "lambda:InvokeFunction",
        Effect: "Allow",
        Resource: [
          { "Fn::GetAtt": [fnId, "Arn"] },
          { "Fn::Join": ["", [{ "Fn::GetAtt": [fnId, "Arn"] }, ":*"]] },
        ],
      },
    ]);
  });

  it("アプリの 3 つの Lambda は、JSON 形式のログを、保持期間 30 日の専用のロググループに出す", () => {
    const fns = Object.entries(prod.findResources("AWS::Lambda::Function")).filter(([k]) =>
      /^Api(Handler|AdminHandler|Expire)[0-9A-F]{8}$/.test(k),
    );
    expect(fns).toHaveLength(3);
    const groups = prod.findResources("AWS::Logs::LogGroup");
    for (const [, fn] of fns) {
      const logging = fn.Properties.LoggingConfig;
      expect(logging.LogFormat).toBe("JSON");
      const group = groups[logging.LogGroup.Ref];
      expect(group?.Properties.RetentionInDays).toBe(30);
    }
  });

  it("アラームの通知の SNS トピックに許すのは、アラームからの発行の 1 つだけ", () => {
    const policies = resourcesOf(prod, "AWS::SNS::TopicPolicy");
    expect(policies).toHaveLength(1);
    const [policy] = policies;
    const allows = policy?.Properties.PolicyDocument.Statement.filter(
      (s: { Effect: string }) => s.Effect === "Allow",
    );
    expect(allows).toHaveLength(1);
    expect(allows[0]).toMatchObject({
      Sid: "AllowCloudWatchAlarms",
      Principal: { Service: "cloudwatch.amazonaws.com" },
      Action: "sns:Publish",
    });
  });
});
