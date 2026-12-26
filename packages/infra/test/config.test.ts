import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadAccount, loadConfig, loadEnvName } from "../lib/config.js";
import { ProvenixStack } from "../lib/provenix-stack.js";
import { synthTemplate } from "./synth.js";

const ctx = (values: Record<string, string>) => (key: string) => values[key];
const ENV_KEYS = [
  "PROVENIX_SES_VERIFIED_DOMAIN",
  "PROVENIX_FROM_EMAIL",
  "PROVENIX_ACCOUNT_ID",
] as const;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("loadConfig（sesVerifiedDomain）", () => {
  const base = { env: "dev", fromEmail: "no-reply@recruit.example.jp" };

  it("未指定なら設定しない", () => {
    expect(loadConfig(ctx(base))).not.toHaveProperty("sesVerifiedDomain");
  });

  it("コンテキスト、または環境変数 PROVENIX_SES_VERIFIED_DOMAIN で指定できる", () => {
    expect(
      loadConfig(ctx({ ...base, sesVerifiedDomain: "recruit.example.jp" })).sesVerifiedDomain,
    ).toBe("recruit.example.jp");
    process.env.PROVENIX_SES_VERIFIED_DOMAIN = "recruit.example.jp";
    expect(loadConfig(ctx(base)).sesVerifiedDomain).toBe("recruit.example.jp");
    // 空文字は未指定として環境変数に切り替える
    expect(loadConfig(ctx({ ...base, sesVerifiedDomain: "" })).sesVerifiedDomain).toBe(
      "recruit.example.jp",
    );
  });

  it("前後の空白・大文字小文字の違いは吸収し、それ以外の不一致はエラー", () => {
    expect(
      loadConfig(ctx({ ...base, sesVerifiedDomain: " Recruit.Example.JP " })).sesVerifiedDomain,
    ).toBe("recruit.example.jp");
    expect(() => loadConfig(ctx({ ...base, sesVerifiedDomain: "example.jp" }))).toThrow(
      /一致しません/,
    );
    expect(() =>
      loadConfig(
        ctx({
          ...base,
          fromEmail: "a@mail.recruit.example.jp",
          sesVerifiedDomain: "recruit.example.jp",
        }),
      ),
    ).toThrow(/サブドメイン/);
  });

  it("空の環境変数は未指定として扱う", () => {
    // GitHub の Variable が未設定だと空文字で渡る
    process.env.PROVENIX_SES_VERIFIED_DOMAIN = "";
    expect(loadConfig(ctx(base))).not.toHaveProperty("sesVerifiedDomain");
  });
});

describe("Cognito の送信元（SES の ID）", () => {
  function sourceArn(values: Record<string, string>) {
    const pools = synthTemplate(
      (app, webDistDir) =>
        new ProvenixStack(app, "Provenix", {
          env: { account: "123456789012", region: "ap-northeast-1" },
          webDistDir,
          config: loadConfig(ctx(values)),
        }),
    ).findResources("AWS::Cognito::UserPool");
    return JSON.stringify(Object.values(pools)[0]?.Properties.EmailConfiguration.SourceArn);
  }

  it("ドメインを指定するとドメインの ID、指定しなければアドレスの ID を使う", () => {
    const from = { env: "dev", fromEmail: "no-reply@recruit.example.jp" };
    expect(sourceArn({ ...from, sesVerifiedDomain: "recruit.example.jp" })).toContain(
      "identity/recruit.example.jp",
    );
    expect(sourceArn(from)).toContain("identity/no-reply@recruit.example.jp");
  }, 120_000);
});

describe("loadEnvName", () => {
  it("環境名は必須で、既定値を置かない（スタック名が環境で変わらないため）", () => {
    expect(loadEnvName(ctx({ env: "prod" }))).toBe("prod");
    expect(() => loadEnvName(ctx({}))).toThrow("-c env=dev または -c env=prod を指定してください");
    expect(() => loadEnvName(ctx({ env: "stg" }))).toThrow("stg");
  });
});

describe("loadAccount", () => {
  it("デプロイ先のアカウント ID は必須（認証情報のアカウントをそのまま使わない）", () => {
    expect(() => loadAccount(ctx({}))).toThrow("PROVENIX_ACCOUNT_ID で指定してください");
    expect(() => loadAccount(ctx({ account: "1234" }))).toThrow("1234");
    expect(loadAccount(ctx({ account: "123456789012" }))).toBe("123456789012");
    process.env.PROVENIX_ACCOUNT_ID = " 210987654321 ";
    expect(loadAccount(ctx({}))).toBe("210987654321");
  });
});
