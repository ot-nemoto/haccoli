import {
  type CognitoIdentityProviderClient,
  InitiateAuthCommand,
  RespondToAuthChallengeCommand,
  type RespondToAuthChallengeCommandOutput,
  RevokeTokenCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { isRole, type Role } from "@provenix/core";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import { ApiError } from "./errors.js";

/**
 * パスコード（メールの OTP）のログイン（docs/design.md §17.2）。API の Lambda が Cognito を呼ぶ。
 * トークンはログインの本人確認にだけ使い、画面にもテーブルにも置かない
 */
export interface LoginService {
  /** パスコードをメールで送らせ、確認に使う値（Cognito の Session）を返す */
  start(email: string): Promise<{ challenge: string }>;
  /** パスコードを確かめ、利用者とログイン時のグループを返す。リフレッシュトークンはすぐに失効させる */
  verify(input: {
    email: string;
    code: string;
    challenge: string;
  }): Promise<{ sub: string; groups: Role[] }>;
}

export const retryCode = () => new ApiError(400, "LOGIN_RETRY", "パスコードが正しくありません。");
export const restartLogin = () =>
  new ApiError(
    400,
    "LOGIN_RESTART",
    "パスコードの有効期限が切れたか、ログインできないアカウントです。最初からやり直してください。",
  );
export const tooManyRequests = () =>
  new ApiError(
    429,
    "TOO_MANY_REQUESTS",
    "試行回数が上限に達しました。しばらく時間をおいてからお試しください。",
  );

/** Cognito のエラーを、画面で扱える API のエラーにする。想定外はそのまま投げる（500） */
export function toLoginError(e: unknown): unknown {
  const name = (e as { name?: string })?.name;
  switch (name) {
    case "CodeMismatchException":
      return retryCode();
    case "ExpiredCodeException":
    case "NotAuthorizedException":
    case "UserNotFoundException":
      return restartLogin();
    case "LimitExceededException":
    case "TooManyRequestsException":
    case "TooManyFailedAttemptsException":
      return tooManyRequests();
    default:
      return e;
  }
}

/** ID トークンの検証（テストでは差し替える） */
export interface IdTokenVerifier {
  verify(token: string): Promise<{ sub: string; "cognito:groups"?: unknown }>;
}

export function cognitoLogin(props: {
  cognito: CognitoIdentityProviderClient;
  userPoolId: string;
  clientId: string;
  verifier?: IdTokenVerifier;
}): LoginService {
  const { cognito, clientId } = props;
  const verifier: IdTokenVerifier =
    props.verifier ??
    CognitoJwtVerifier.create({ userPoolId: props.userPoolId, tokenUse: "id", clientId });

  /** リフレッシュトークンを失効させる（失敗してもログインは進める。期限は 8 時間） */
  const revoke = async (token: string | undefined) => {
    if (!token) return;
    await cognito
      .send(new RevokeTokenCommand({ ClientId: clientId, Token: token }))
      .catch((e: unknown) =>
        console.error(
          JSON.stringify({ msg: "revoke_failed", name: (e as Error)?.name ?? "unknown" }),
        ),
      );
  };

  const challengeOf = (res: RespondToAuthChallengeCommandOutput) =>
    res.ChallengeName === "EMAIL_OTP" && res.Session ? res.Session : undefined;

  return {
    async start(email) {
      try {
        const first = await cognito.send(
          new InitiateAuthCommand({
            AuthFlow: "USER_AUTH",
            ClientId: clientId,
            AuthParameters: { USERNAME: email, PREFERRED_CHALLENGE: "EMAIL_OTP" },
          }),
        );
        // パスコードを経ずにトークンが返ることは想定しない（クライアントは USER_AUTH の EMAIL_OTP だけ）。
        // 返ったときは、リフレッシュトークンを失効させてからやり直してもらう
        if (first.AuthenticationResult) {
          await revoke(first.AuthenticationResult.RefreshToken);
          throw restartLogin();
        }
        let challenge = challengeOf(first);
        // 優先のチャレンジが受け付けられず選択を求められたときは、EMAIL_OTP を選ぶ
        if (!challenge && first.ChallengeName === "SELECT_CHALLENGE") {
          const selected = await cognito.send(
            new RespondToAuthChallengeCommand({
              ChallengeName: "SELECT_CHALLENGE",
              ClientId: clientId,
              Session: first.Session,
              ChallengeResponses: { USERNAME: email, ANSWER: "EMAIL_OTP" },
            }),
          );
          challenge = challengeOf(selected);
        }
        if (!challenge) {
          // 想定外のチャレンジ。登録済みかどうかが応答で分からないよう、500 にせずやり直してもらう
          console.error(
            JSON.stringify({ msg: "unexpected_challenge", name: first.ChallengeName ?? "(none)" }),
          );
          throw restartLogin();
        }
        return { challenge };
      } catch (e) {
        throw toLoginError(e);
      }
    },

    async verify(input) {
      let res: RespondToAuthChallengeCommandOutput;
      try {
        res = await cognito.send(
          new RespondToAuthChallengeCommand({
            ChallengeName: "EMAIL_OTP",
            ClientId: clientId,
            Session: input.challenge,
            ChallengeResponses: { USERNAME: input.email, EMAIL_OTP_CODE: input.code },
          }),
        );
      } catch (e) {
        throw toLoginError(e);
      }
      const r = res.AuthenticationResult;
      if (!r?.IdToken) {
        await revoke(r?.RefreshToken);
        throw restartLogin();
      }
      try {
        // 署名・発行者・aud（クライアント ID）・token_use=id を確かめる（§17.2）
        const payload = await verifier.verify(r.IdToken);
        const raw = payload["cognito:groups"];
        const groups = (Array.isArray(raw) ? raw : []).filter(isRole);
        return { sub: payload.sub, groups };
      } finally {
        // トークンは以後使わない。リフレッシュトークンを失効させる
        await revoke(r.RefreshToken);
      }
    },
  };
}
