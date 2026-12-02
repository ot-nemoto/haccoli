import { describe, expect, it } from "vitest";
import { safeReturnPath, screenOfPath } from "./roles.js";

describe("safeReturnPath", () => {
  it.each([
    ["/exam/abc", "/exam/abc"],
    ["/exam", "/exam"],
    ["/examx", "/exam"],
    ["/grader", "/exam"],
    ["https://evil.example.com/exam", "/exam"],
    ["//evil.example.com/exam", "/exam"],
    ["/exam//evil.example.com", "/exam"],
    [undefined, "/exam"],
    [123, "/exam"],
  ])("候補者: %j → %s", (from, expected) => {
    expect(safeReturnPath("candidate", from)).toBe(expected);
  });
});

describe("safeReturnPath（管理者）", () => {
  it.each([
    ["/admin/users", "/admin/users"],
    ["/admin", "/admin"],
    ["/administrator", "/admin"],
    ["/grader", "/admin"],
    ["/exam/abc", "/admin"],
  ])("%j → %s", (from, expected) => {
    expect(safeReturnPath("admin", from)).toBe(expected);
  });
});

describe("screenOfPath（401 のときに戻るログイン画面）", () => {
  it.each([
    ["/admin", "admin"],
    ["/admin/users", "admin"],
    ["/administrator", "candidate"],
    ["/grader", "grader"],
    ["/grader/abc", "grader"],
    ["/exam/abc", "candidate"],
    ["/", "candidate"],
  ])("%s → %s", (path, expected) => {
    expect(screenOfPath(path)).toBe(expected);
  });
});
