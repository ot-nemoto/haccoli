import { describe, expect, it } from "vitest";
import { effectiveRoles, ensureOwned } from "./auth.js";
import { ApiError } from "./errors.js";

describe("effectiveRoles（§14.3）", () => {
  const profile = (roles: ("candidate" | "grader" | "admin")[]) => ({
    sub: "s",
    email: "s@example.com",
    name: "n",
    roles,
    disabled: false,
    createdAt: "",
  });

  it("ログイン時のグループと登録情報の両方にあるロールだけ", () => {
    expect(effectiveRoles(profile(["grader", "admin"]), ["grader", "admin"])).toEqual([
      "grader",
      "admin",
    ]);
    expect(effectiveRoles(profile(["grader", "admin"]), ["grader"])).toEqual(["grader"]);
    expect(effectiveRoles(profile(["grader"]), ["grader", "admin"])).toEqual(["grader"]);
    expect(effectiveRoles(profile(["candidate"]), [])).toEqual([]);
  });
});

describe("ensureOwned", () => {
  const user = { sub: "me", name: "x", roles: ["candidate" as const] };

  it("所有者なら通す", () => {
    expect(() => ensureOwned("me", user)).not.toThrow();
    expect(() => ensureOwned(["other", "me"], user)).not.toThrow();
  });

  it("他人のリソースは存在を隠して 404", () => {
    try {
      ensureOwned(["other"], user);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).status).toBe(404);
    }
  });
});
