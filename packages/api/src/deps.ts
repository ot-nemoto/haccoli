import type { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { FileStore, SessionStore } from "@provenix/core";
import type { LoginService } from "./login.js";

/** 2 つの API の Lambda に共通の依存 */
export interface BaseApiDeps {
  ddb: DynamoDBDocumentClient;
  tableName: string;
  now?: () => Date;
  files?: FileStore;
  /** ログインのセッション（docs/design.md §17.3） */
  sessions: SessionStore;
  /** CloudFront がオリジンへの要求に付ける秘密のヘッダーの値（§17.4） */
  originSecret: string;
}

/** 候補者・採点者の API の依存。ログインの API（§17.2）もこの Lambda に置く */
export interface ApiDeps extends BaseApiDeps {
  login: LoginService;
}

/**
 * 管理者 API の依存（docs/design.md §14.3）。Cognito のユーザー管理と監査ログのテーブルは、
 * 管理者 API の Lambda だけが使う。実行者（actor）はリクエストごとに、認可済みの管理者から作る。
 */
export interface AdminApiDeps extends BaseApiDeps {
  cognito: CognitoIdentityProviderClient;
  userPoolId: string;
  auditTableName: string;
}
