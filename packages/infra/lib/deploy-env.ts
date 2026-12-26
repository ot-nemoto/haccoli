import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * Deploy ワークフロー（.github/workflows/deploy.yml）のデプロイ先の判定。
 * - push：develop → dev、master → prod
 * - 手動実行（workflow_dispatch）：選んだ環境
 * - prod へは master ブランチからだけ（手動実行でも）
 *
 * ワークフローは、依存を入れずに `node packages/infra/lib/deploy-env.ts` で実行する
 * （Node の型の除去で動くよう、型の注釈以外の TypeScript の構文は使わない）
 */
export type DeployEnv = "dev" | "prod";

export interface DeployEvent {
  /** github.event_name */
  event: string;
  /**
   * github.ref（refs/heads/<ブランチ> など）。ref_name ではなく ref を使う
   * （ref_name では、master という名前のタグとブランチを区別できない）
   */
  ref: string;
  /** 手動実行で選んだ環境（inputs.environment） */
  inputEnv?: string;
}

export function resolveDeployEnv(e: DeployEvent): DeployEnv {
  // ブランチ以外（タグなど）からはデプロイしない
  const branch = e.ref.startsWith("refs/heads/") ? e.ref.slice("refs/heads/".length) : undefined;
  if (!branch) throw new Error(`ブランチからだけデプロイできます: ${e.ref || "（未指定）"}`);
  let env: string;
  if (e.event === "workflow_dispatch") {
    env = e.inputEnv ?? "";
  } else if (e.event === "push" && branch === "master") {
    env = "prod";
  } else if (e.event === "push" && branch === "develop") {
    env = "dev";
  } else {
    throw new Error(`デプロイしないイベントです: ${e.event}（${branch}）`);
  }
  if (env !== "dev" && env !== "prod") {
    throw new Error(`デプロイ先は dev か prod です: ${env || "（未指定）"}`);
  }
  if (env === "prod" && branch !== "master") {
    throw new Error("prod へは master ブランチからのみデプロイできます");
  }
  return env;
}

// ワークフローから実行したとき：環境変数から読み、結果を GITHUB_OUTPUT に書く
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const env = resolveDeployEnv({
      event: process.env.EVENT ?? "",
      ref: process.env.REF ?? "",
      inputEnv: process.env.INPUT_ENV || undefined,
    });
    console.log(`デプロイ先: ${env}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `env=${env}\n`);
  } catch (e) {
    console.log(`::error::${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
