import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "./context.js";

/**
 * CLI のコマンド（docs/runbook.md）。main.ts を実際に動かし、core の変更処理とスタックの読み込みだけを
 * 差し替える。確認：prod の変更操作は確認し、取り返しのつかない操作（user:purge）は dev でも確認する。
 * -y で省略できる。確認で yes 以外を答えたら、何もしないで止まる
 */
const io = vi.hoisted(() => ({ answer: "", question: vi.fn(), close: vi.fn() }));
vi.mock("node:readline/promises", () => ({
  createInterface: () => ({
    question: io.question.mockImplementation(async () => io.answer),
    close: io.close,
  }),
}));

// コマンドのテスト用。core の変更処理と、スタックの読み込みを差し替える
const core = vi.hoisted(() => ({
  planPurge: vi.fn(),
  executePurge: vi.fn(),
  disableUser: vi.fn(),
  registerUser: vi.fn(),
  findUserByEmail: vi.fn(),
  addRole: vi.fn(),
  exportResultsCsv: vi.fn(),
  publishExam: vi.fn(),
  listAttempts: vi.fn(),
  listExams: vi.fn(),
}));
vi.mock("@provenix/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@provenix/core")>()),
  ...core,
}));
const cli = vi.hoisted(() => ({ createContext: vi.fn() }));
vi.mock("./context.js", () => ({ createContext: cli.createContext }));

const { confirmAlways, confirmIfProd } = await import("./confirm.js");
const ctx = (env: "dev" | "prod") => ({ env }) as Context;

beforeEach(() => {
  io.answer = "";
  io.question.mockClear();
  io.close.mockClear();
});

describe("confirmIfProd（prod の変更操作）", () => {
  it("dev では聞かない", async () => {
    await confirmIfProd(ctx("dev"), "登録します。", false);
    expect(io.question).not.toHaveBeenCalled();
  });

  it("prod でも -y なら聞かない", async () => {
    await confirmIfProd(ctx("prod"), "登録します。", true);
    expect(io.question).not.toHaveBeenCalled();
  });

  it.each(["yes", " YES "])("prod で %j と答えたら続ける", async (answer) => {
    io.answer = answer;
    await confirmIfProd(ctx("prod"), "登録します。", false);
    expect(io.question).toHaveBeenCalledWith("[prod] 登録します。 よろしいですか？ (yes/no): ");
    expect(io.close).toHaveBeenCalled();
  });

  it.each(["no", "", "y"])("prod で %j と答えたら中止する", async (answer) => {
    io.answer = answer;
    await expect(confirmIfProd(ctx("prod"), "登録します。", false)).rejects.toThrow("中止しました");
    expect(io.close).toHaveBeenCalled();
  });
});

describe("confirmAlways（取り返しのつかない操作）", () => {
  it("dev でも聞き、yes 以外なら中止する", async () => {
    io.answer = "no";
    await expect(confirmAlways(ctx("dev"), "削除します。", false)).rejects.toThrow("中止しました");
    expect(io.question).toHaveBeenCalledWith("[dev] 削除します。 よろしいですか？ (yes/no): ");
  });

  it("yes なら続け、-y なら聞かない", async () => {
    io.answer = "yes";
    await confirmAlways(ctx("dev"), "削除します。", false);
    expect(io.question).toHaveBeenCalledWith("[dev] 削除します。 よろしいですか？ (yes/no): ");
    io.question.mockClear();
    await confirmAlways(ctx("prod"), "削除します。", true);
    expect(io.question).not.toHaveBeenCalled();
  });
});

describe("コマンドと確認のつながり", () => {
  let exit: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;
  const argv = process.argv;
  beforeEach(() => {
    vi.resetModules();
    for (const f of Object.values(core)) f.mockReset();
    cli.createContext.mockReset().mockImplementation(async (env: string) => ({
      env,
      region: "ap-northeast-1",
      outputs: { SubmissionsBucket: "b", WebUrl: "https://example.cloudfront.net" },
      deps: {},
      s3: {},
    }));
    core.planPurge.mockResolvedValue({
      user: { sub: "s", name: "候補", email: "c@example.com" },
      attempts: [],
    });
    core.disableUser.mockResolvedValue({ name: "候補", email: "c@example.com" });
    core.registerUser.mockResolvedValue({ sub: "s", name: "候補", email: "c@example.com" });
    core.findUserByEmail.mockImplementation(async (_deps: unknown, email: string) => users[email]);
    exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "table").mockImplementation(() => {});
  });
  afterEach(() => {
    process.argv = argv;
    vi.restoreAllMocks();
  });

  /**
   * main.ts は読み込むと process.argv を解釈して実行する。失敗すると process.exit(1) を呼ぶ。
   * 成功時の終わりは until で判定する
   */
  async function run(until: () => boolean, ...args: string[]) {
    process.argv = ["node", "provenix-admin", ...args];
    await import("./main.js");
    await vi.waitFor(() => {
      if (exit.mock.calls.length === 0 && !until()) throw new Error("実行中");
    });
  }

  const purged = () => core.executePurge.mock.calls.length > 0;
  const user = (email: string, roles: string[], disabled = false) => ({
    sub: email,
    email,
    name: `氏名 ${email}`,
    roles,
    disabled,
  });
  const users: Record<string, ReturnType<typeof user>> = {
    "c@example.com": user("c@example.com", ["candidate"]),
    "admin@example.com": user("admin@example.com", ["admin"]),
    "staff@example.com": user("staff@example.com", ["admin", "grader"]),
    "off@example.com": user("off@example.com", ["candidate"], true),
    "old@example.com": user("old@example.com", []),
  };

  it("user:purge は dev でも確認し、no なら削除しない", async () => {
    io.answer = "no";
    await run(() => false, "-e", "dev", "user:purge", "--email", "c@example.com");
    expect(exit).toHaveBeenCalledWith(1);
    expect(io.question).toHaveBeenCalledWith(
      "[dev] 上記を削除します。元に戻せません。 よろしいですか？ (yes/no): ",
    );
    expect(error).toHaveBeenCalledWith("エラー: 中止しました");
    expect(core.executePurge).not.toHaveBeenCalled();
  });

  it("user:purge は yes と答えてから削除する", async () => {
    io.answer = "yes";
    await run(purged, "-e", "dev", "user:purge", "--email", "c@example.com");
    expect(io.question.mock.invocationCallOrder[0]).toBeLessThan(
      core.executePurge.mock.invocationCallOrder[0] ?? 0,
    );
    expect(exit).not.toHaveBeenCalled();
  });

  it("user:purge でも -y なら聞かずに削除する", async () => {
    await run(purged, "-e", "dev", "-y", "user:purge", "--email", "c@example.com");
    expect(io.question).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it.each([
    ["candidate:disable", ["--email", "c@example.com"], core.disableUser],
    ["candidate:add", ["--email", "c@example.com", "--name", "候補"], core.registerUser],
  ])("prod の %s は確認し、no なら変更しない", async (command, opts, fn) => {
    io.answer = "no";
    await run(() => false, "-e", "prod", command, ...opts);
    expect(exit).toHaveBeenCalledWith(1);
    expect(io.question).toHaveBeenCalled();
    expect(fn).not.toHaveBeenCalled();
  });

  it("dev の candidate:disable は聞かずに変更する", async () => {
    await run(
      () => core.disableUser.mock.calls.length > 0,
      "-e",
      "dev",
      "candidate:disable",
      "--email",
      "c@example.com",
    );
    expect(io.question).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  describe("無効化は、コマンド名のロールを持つ相手だけ（取り違えて別の人を止めない）", () => {
    it.each([
      [
        "candidate:disable",
        "admin@example.com",
        "admin@example.com は候補者ではありません（ロール: admin）",
      ],
      [
        "grader:disable",
        "c@example.com",
        "c@example.com は採点者ではありません（ロール: candidate）",
      ],
      [
        "admin:disable",
        "c@example.com",
        "c@example.com は管理者ではありません（ロール: candidate）",
      ],
      [
        "candidate:disable",
        "none@example.com",
        "登録されていないメールアドレスです: none@example.com",
      ],
      [
        "candidate:disable",
        "old@example.com",
        "old@example.com にはロールがありません。user:migrate-roles で移行が済んでいるか確かめてください",
      ],
    ])("%s %s は、聞かずにエラーで止まり、変更しない", async (command, email, message) => {
      await run(() => false, "-e", "prod", "-y", command, "--email", email);
      expect(exit).toHaveBeenCalledWith(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining(`エラー: ${message}`));
      expect(io.question).not.toHaveBeenCalled();
      expect(core.disableUser).not.toHaveBeenCalled();
    });

    it("ロールが合えば、ほかのロールも止まることを確認に出してから無効化する", async () => {
      io.answer = "yes";
      await run(
        () => core.disableUser.mock.calls.length > 0,
        "-e",
        "prod",
        "grader:disable",
        "--email",
        "staff@example.com",
      );
      expect(io.question).toHaveBeenCalledWith(
        "[prod] 氏名 staff@example.com <staff@example.com>（admin, grader）を無効化します。持っているすべてのロールが使えなくなります。 よろしいですか？ (yes/no): ",
      );
      expect(io.question.mock.invocationCallOrder[0]).toBeLessThan(
        core.disableUser.mock.invocationCallOrder[0] ?? 0,
      );
      expect(core.disableUser).toHaveBeenCalledWith(expect.anything(), {
        email: "staff@example.com",
      });
    });

    it("無効化済みの相手は、途中で失敗した無効化のやり直しとして、もう一度無効化する", async () => {
      await run(
        () => core.disableUser.mock.calls.length > 0,
        "-e",
        "dev",
        "candidate:disable",
        "--email",
        "off@example.com",
      );
      expect(exit).not.toHaveBeenCalled();
      expect(core.disableUser).toHaveBeenCalledWith(expect.anything(), {
        email: "off@example.com",
      });
    });
  });

  describe("そのほかのコマンド", () => {
    it("exam:publish --dry-run は検証だけで、スタックにも接続せず、投入しない", async () => {
      const dir = fileURLToPath(new URL("../../../exams/sample-2026", import.meta.url));
      let printed = false;
      vi.mocked(console.log).mockImplementation((m: unknown) => {
        if (String(m).startsWith("検証 OK")) printed = true;
      });
      await run(() => printed, "-e", "prod", "exam:publish", "--dir", dir, "--dry-run");
      // 検証のあと、ほかの処理が走らないことを確かめるため、少し待つ
      await new Promise((r) => setTimeout(r, 50));
      expect(exit).not.toHaveBeenCalled();
      expect(cli.createContext).not.toHaveBeenCalled();
      expect(core.publishExam).not.toHaveBeenCalled();
    });

    it("exam:list は、未公開の課題（画面で作って、まだ公開していない）を「（未公開）」と出す", async () => {
      core.listExams.mockResolvedValue([
        {
          examId: "pub",
          title: "公開済み",
          latestVersion: 2,
          updatedAt: "2026-11-01T00:00:00.000Z",
        },
        { examId: "draft", title: "未公開", updatedAt: "2026-11-02T00:00:00.000Z" },
      ]);
      const table = vi.mocked(console.table);
      await run(() => table.mock.calls.length > 0, "-e", "dev", "exam:list");
      expect(table.mock.calls[0]?.[0]).toEqual([
        expect.objectContaining({ examId: "pub", latestVersion: 2 }),
        expect.objectContaining({ examId: "draft", latestVersion: "（未公開）" }),
      ]);
    });

    it("attempt:list --status の不正な値は、スタックに接続せずに止まる", async () => {
      await run(() => false, "-e", "dev", "attempt:list", "--status", "DONE");
      expect(exit).toHaveBeenCalledWith(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining("--status は NOT_STARTED"));
      expect(cli.createContext).not.toHaveBeenCalled();
      expect(core.listAttempts).not.toHaveBeenCalled();
    });

    describe("result:export のファイル（個人情報を含む）", () => {
      let dir: string;
      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "provenix-cli-"));
        core.exportResultsCsv.mockResolvedValue({ csv: "\uFEFFa,b\r\n", rows: 1 });
      });
      afterEach(() => rmSync(dir, { recursive: true, force: true }));

      it.each([
        ["新しく作る", false],
        ["既にある（誰でも読める権限）ファイルを上書きする", true],
      ])("%s場合も、所有者だけが読み書きできる（600）", async (_, exists) => {
        const out = join(dir, "results.csv");
        if (exists) {
          writeFileSync(out, "old");
          chmodSync(out, 0o644);
        }
        await run(
          () => core.exportResultsCsv.mock.calls.length > 0 && readFileSync(out, "utf8") !== "old",
          "-e",
          "dev",
          "result:export",
          "--exam",
          "ex",
          "--out",
          out,
        );
        expect(statSync(out).mode & 0o777).toBe(0o600);
        expect(readFileSync(out, "utf8")).toBe("\uFEFFa,b\r\n");
      });
    });

    describe("admin:add・grader:add（登録済みの職員にはロールを付ける）", () => {
      beforeEach(() => {
        core.addRole.mockImplementation(
          async (_d: unknown, i: { email: string; role: string }) => ({
            ...users[i.email],
            roles: [...(users[i.email]?.roles ?? []), i.role],
          }),
        );
      });

      it("登録済みならロールを付け、新しく登録しない（--name は使わない）", async () => {
        await run(
          () => core.addRole.mock.calls.length > 0,
          "-e",
          "dev",
          "grader:add",
          "--email",
          "admin@example.com",
          "--name",
          "別名",
        );
        expect(core.addRole).toHaveBeenCalledWith(expect.anything(), {
          email: "admin@example.com",
          role: "grader",
        });
        expect(core.registerUser).not.toHaveBeenCalled();
      });

      it("無効化済みの利用者には付けない", async () => {
        await run(() => false, "-e", "dev", "admin:add", "--email", "off@example.com");
        expect(exit).toHaveBeenCalledWith(1);
        expect(error).toHaveBeenCalledWith("エラー: 無効化された利用者です: off@example.com");
        expect(core.addRole).not.toHaveBeenCalled();
      });

      it("未登録なら --name が必要で、なければ登録しない。あれば登録する", async () => {
        await run(() => false, "-e", "dev", "admin:add", "--email", "new@example.com");
        expect(exit).toHaveBeenCalledWith(1);
        expect(error).toHaveBeenCalledWith("エラー: 新規登録には --name が必要です");
        expect(core.registerUser).not.toHaveBeenCalled();

        exit.mockClear();
        vi.resetModules();
        await run(
          () => core.registerUser.mock.calls.length > 0,
          "-e",
          "dev",
          "admin:add",
          "--email",
          "new@example.com",
          "--name",
          "新しい 管理者",
        );
        expect(core.registerUser).toHaveBeenCalledWith(expect.anything(), {
          email: "new@example.com",
          name: "新しい 管理者",
          roles: ["admin"],
        });
      });
    });
  });
});
