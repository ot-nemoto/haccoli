import {
  CognitoIdentityProviderClient,
  InitiateAuthCommand,
  RespondToAuthChallengeCommand,
  RevokeTokenCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./errors.js";
import { cognitoLogin } from "./login.js";

const cognito = new CognitoIdentityProviderClient({ region: "ap-northeast-1" });
const cognitoMock = mockClient(cognito);
const verify = vi.fn();
const login = cognitoLogin({
  cognito,
  userPoolId: "pool",
  clientId: "client",
  verifier: { verify },
});

const cognitoError = (name: string) => Object.assign(new Error(name), { name });
const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof ApiError ? `${e.status} ${e.code}` : (e as Error).message;
  }
  return "ok";
};

describe("パスコードのログイン（docs/design.md §17.2）", () => {
  beforeEach(() => {
    cognitoMock.reset();
    verify.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("start は USER_AUTH で EMAIL_OTP を求め、Cognito の Session を返す", async () => {
    cognitoMock.on(InitiateAuthCommand).resolves({ ChallengeName: "EMAIL_OTP", Session: "s-1" });
    expect(await login.start("a@example.com")).toEqual({ challenge: "s-1" });
    expect(cognitoMock.commandCalls(InitiateAuthCommand)[0]?.args[0].input).toEqual({
      AuthFlow: "USER_AUTH",
      ClientId: "client",
      AuthParameters: { USERNAME: "a@example.com", PREFERRED_CHALLENGE: "EMAIL_OTP" },
    });
  });

  it("選択を求められたら EMAIL_OTP を選ぶ", async () => {
    cognitoMock
      .on(InitiateAuthCommand)
      .resolves({ ChallengeName: "SELECT_CHALLENGE", Session: "s-0" });
    cognitoMock
      .on(RespondToAuthChallengeCommand)
      .resolves({ ChallengeName: "EMAIL_OTP", Session: "s-1" });
    expect(await login.start("a@example.com")).toEqual({ challenge: "s-1" });
    expect(cognitoMock.commandCalls(RespondToAuthChallengeCommand)[0]?.args[0].input).toEqual({
      ChallengeName: "SELECT_CHALLENGE",
      ClientId: "client",
      Session: "s-0",
      ChallengeResponses: { USERNAME: "a@example.com", ANSWER: "EMAIL_OTP" },
    });
  });

  it("パスコードを経ずにトークンが返ったら、リフレッシュトークンを失効させてやり直してもらう", async () => {
    cognitoMock.on(InitiateAuthCommand).resolves({
      AuthenticationResult: { IdToken: "i", AccessToken: "a", RefreshToken: "r-0" },
    });
    cognitoMock.on(RevokeTokenCommand).resolves({});
    expect(await codeOf(login.start("a@example.com"))).toBe("400 LOGIN_RESTART");
    expect(cognitoMock.commandCalls(RevokeTokenCommand)[0]?.args[0].input).toEqual({
      ClientId: "client",
      Token: "r-0",
    });
  });

  it("想定外のチャレンジは 500 にせず、やり直してもらう（登録済みかどうかを応答で分からせない）", async () => {
    cognitoMock.on(InitiateAuthCommand).resolves({ ChallengeName: "PASSWORD", Session: "s" });
    expect(await codeOf(login.start("a@example.com"))).toBe("400 LOGIN_RESTART");
  });

  it("start の試行の上限は 429", async () => {
    cognitoMock.on(InitiateAuthCommand).rejects(cognitoError("LimitExceededException"));
    expect(await codeOf(login.start("a@example.com"))).toBe("429 TOO_MANY_REQUESTS");
  });

  it("verify は ID トークンを検証して利用者とグループを返し、リフレッシュトークンをすぐに失効させる", async () => {
    cognitoMock.on(RespondToAuthChallengeCommand).resolves({
      AuthenticationResult: { IdToken: "id-token", AccessToken: "a", RefreshToken: "r-1" },
    });
    cognitoMock.on(RevokeTokenCommand).resolves({});
    verify.mockResolvedValue({ sub: "sub-1", "cognito:groups": ["grader", "admin", "other"] });
    expect(
      await login.verify({ email: "a@example.com", code: "123456", challenge: "s-1" }),
    ).toEqual({ sub: "sub-1", groups: ["grader", "admin"] });
    expect(verify).toHaveBeenCalledWith("id-token");
    expect(cognitoMock.commandCalls(RespondToAuthChallengeCommand)[0]?.args[0].input).toEqual({
      ChallengeName: "EMAIL_OTP",
      ClientId: "client",
      Session: "s-1",
      ChallengeResponses: { USERNAME: "a@example.com", EMAIL_OTP_CODE: "123456" },
    });
    expect(cognitoMock.commandCalls(RevokeTokenCommand)[0]?.args[0].input).toEqual({
      ClientId: "client",
      Token: "r-1",
    });
  });

  it("グループの無い利用者は空のグループ。ID トークンの検証に失敗したら、失効させてから投げる", async () => {
    cognitoMock.on(RespondToAuthChallengeCommand).resolves({
      AuthenticationResult: { IdToken: "id-token", RefreshToken: "r-1" },
    });
    cognitoMock.on(RevokeTokenCommand).resolves({});
    verify.mockResolvedValueOnce({ sub: "sub-1" });
    expect(
      (await login.verify({ email: "a@example.com", code: "123456", challenge: "s" })).groups,
    ).toEqual([]);
    verify.mockRejectedValueOnce(new Error("invalid token"));
    expect(
      await codeOf(login.verify({ email: "a@example.com", code: "123456", challenge: "s" })),
    ).toBe("invalid token");
    expect(cognitoMock.commandCalls(RevokeTokenCommand)).toHaveLength(2);
  });

  it("失効に失敗しても、ログインは進める（リフレッシュトークンの期限は 8 時間）", async () => {
    cognitoMock.on(RespondToAuthChallengeCommand).resolves({
      AuthenticationResult: { IdToken: "id-token", RefreshToken: "r-1" },
    });
    cognitoMock.on(RevokeTokenCommand).rejects(cognitoError("InternalErrorException"));
    verify.mockResolvedValue({ sub: "sub-1", "cognito:groups": ["candidate"] });
    expect(
      (await login.verify({ email: "a@example.com", code: "123456", challenge: "s" })).sub,
    ).toBe("sub-1");
  });

  it.each([
    ["CodeMismatchException", "400 LOGIN_RETRY"],
    ["ExpiredCodeException", "400 LOGIN_RESTART"],
    ["NotAuthorizedException", "400 LOGIN_RESTART"],
    ["TooManyFailedAttemptsException", "429 TOO_MANY_REQUESTS"],
    ["InternalErrorException", "InternalErrorException"],
  ])("verify の %s は %s", async (name, expected) => {
    cognitoMock.on(RespondToAuthChallengeCommand).rejects(cognitoError(name));
    expect(
      await codeOf(login.verify({ email: "a@example.com", code: "123456", challenge: "s" })),
    ).toBe(expected);
    expect(verify).not.toHaveBeenCalled();
  });
});
