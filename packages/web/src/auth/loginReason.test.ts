import { describe, expect, it } from "vitest";
import { ApiError } from "../api.js";
import { loginNoticeOf, reasonOf } from "./loginReason.js";

describe("reasonOf", () => {
  it("401 のエラーコードから、ログイン画面で知らせる理由を決める", () => {
    expect(reasonOf(new ApiError(401, "SESSION_EXPIRED", ""))).toBe("expired");
    expect(reasonOf(new ApiError(401, "ACCOUNT_UNAVAILABLE", ""))).toBe("unavailable");
    expect(reasonOf(new ApiError(401, "UNAUTHORIZED", ""))).toBeUndefined();
  });
});

describe("loginNoticeOf", () => {
  it("遷移元が渡した理由を出す", () => {
    expect(loginNoticeOf("expired", { status: "anonymous" })).toBe("expired");
    expect(loginNoticeOf("unavailable", { status: "anonymous", reason: "expired" })).toBe(
      "unavailable",
    );
  });

  it("遷移元が理由を渡さなくても（ガードが送った）、ログインの状態の理由を出す（#106）", () => {
    expect(loginNoticeOf(undefined, { status: "anonymous", reason: "expired" })).toBe("expired");
    expect(loginNoticeOf(undefined, { status: "anonymous", reason: "unavailable" })).toBe(
      "unavailable",
    );
  });

  it("理由が無ければ知らせない（初めて開いた・ログイン中）", () => {
    expect(loginNoticeOf(undefined, { status: "anonymous" })).toBeUndefined();
    expect(loginNoticeOf("other", { status: "anonymous" })).toBeUndefined();
    expect(loginNoticeOf(undefined, { status: "signedIn", reason: "expired" })).toBeUndefined();
  });
});
