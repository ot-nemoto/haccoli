import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveDeployEnv } from "../lib/deploy-env.js";

/** Deploy ワークフローのデプロイ先の判定（.github/workflows/deploy.yml の resolve） */
describe("resolveDeployEnv", () => {
  it.each([
    [{ event: "push", ref: "refs/heads/develop" }, "dev"],
    [{ event: "push", ref: "refs/heads/master" }, "prod"],
    [{ event: "workflow_dispatch", ref: "refs/heads/develop", inputEnv: "dev" }, "dev"],
    [{ event: "workflow_dispatch", ref: "refs/heads/master", inputEnv: "prod" }, "prod"],
    // master から dev を選ぶのは許す（prod の制限だけを守る）
    [{ event: "workflow_dispatch", ref: "refs/heads/master", inputEnv: "dev" }, "dev"],
  ])("%o は %s", (e, env) => {
    expect(resolveDeployEnv(e)).toBe(env);
  });

  it.each([
    [
      { event: "workflow_dispatch", ref: "refs/heads/develop", inputEnv: "prod" },
      "master ブランチからのみ",
    ],
    [
      { event: "workflow_dispatch", ref: "refs/heads/fix/1-x", inputEnv: "prod" },
      "master ブランチからのみ",
    ],
    [{ event: "workflow_dispatch", ref: "refs/heads/develop", inputEnv: "stg" }, "dev か prod"],
    [{ event: "workflow_dispatch", ref: "refs/heads/develop" }, "（未指定）"],
    // ワークフローの on に無いイベント・ブランチでは、何かの間違いなのでデプロイしない
    [{ event: "push", ref: "refs/heads/feature/x" }, "デプロイしないイベント"],
    // 本番のブランチは master。main からはデプロイしない
    [{ event: "push", ref: "refs/heads/main" }, "デプロイしないイベント"],
    [{ event: "pull_request", ref: "refs/heads/master" }, "デプロイしないイベント"],
    // master という名前のタグから prod を選んでも、ブランチではないので拒否する
    [{ event: "workflow_dispatch", ref: "refs/tags/master", inputEnv: "prod" }, "ブランチからだけ"],
    [{ event: "push", ref: "refs/tags/master" }, "ブランチからだけ"],
  ])("%o は拒否する", (e, message) => {
    expect(() => resolveDeployEnv(e)).toThrow(message);
  });
});

const readIfExists = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

describe("ワークフローからの実行（node で直接動かす）", () => {
  const script = fileURLToPath(new URL("../lib/deploy-env.ts", import.meta.url));
  const run = (vars: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "provenix-deploy-env-"));
    const output = join(dir, "output");
    try {
      const stdout = execFileSync(process.execPath, [script], {
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, ...vars },
        encoding: "utf8",
      });
      return { code: 0, stdout, output: readIfExists(output) };
    } catch (e) {
      const err = e as { status: number; stdout: string };
      // 失敗したときも、書かれていればその中身を返す（書かないことを確かめるため）
      return { code: err.status, stdout: err.stdout, output: readIfExists(output) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("結果を GITHUB_OUTPUT に env=... で書く", () => {
    expect(run({ EVENT: "push", REF: "refs/heads/master", INPUT_ENV: "" })).toMatchObject({
      code: 0,
      output: "env=prod\n",
    });
  });

  it("拒否したら、エラーの注釈を出して失敗し、出力しない", () => {
    expect(
      run({ EVENT: "workflow_dispatch", REF: "refs/heads/develop", INPUT_ENV: "prod" }),
    ).toEqual({
      code: 1,
      stdout: "::error::prod へは master ブランチからのみデプロイできます\n",
      output: "",
    });
  });
});
