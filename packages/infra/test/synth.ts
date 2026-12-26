import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, type Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";

/**
 * テストでスタックを合成し、テンプレートを返す。合成に使う一時ディレクトリ
 * （仮の画面と CDK の合成結果）は、合成した後に消す。
 * outdir を指定しない App は、OS の一時ディレクトリに合成結果（cdk.out*）を作って残すため、ここで指定する
 */
export function synthTemplate(build: (app: App, webDistDir: string) => Stack): Template {
  const root = mkdtempSync(join(tmpdir(), "provenix-synth-"));
  try {
    const webDistDir = join(root, "web");
    mkdirSync(webDistDir);
    writeFileSync(join(webDistDir, "index.html"), "<!doctype html>");
    return Template.fromStack(build(new App({ outdir: join(root, "cdk.out") }), webDistDir));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
