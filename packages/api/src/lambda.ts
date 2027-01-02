import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { handle } from "@hono/aws-lambda";
import { dynamoSessionStore, s3FileStore } from "@provenix/core";
import { createApp } from "./app.js";
import { requiredEnv } from "./env.js";
import { cognitoLogin } from "./login.js";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const tableName = requiredEnv("TABLE_NAME");
const files = s3FileStore(new S3Client({}), requiredEnv("SUBMISSIONS_BUCKET"));

export const handler = handle(
  createApp({
    ddb,
    tableName,
    files,
    sessions: dynamoSessionStore({ ddb, tableName }),
    originSecret: requiredEnv("ORIGIN_SECRET"),
    // パスコードのログイン（docs/design.md §17.2）。公開クライアントの API のため IAM の権限は要らない
    login: cognitoLogin({
      cognito: new CognitoIdentityProviderClient({}),
      userPoolId: requiredEnv("USER_POOL_ID"),
      clientId: requiredEnv("USER_POOL_CLIENT_ID"),
    }),
  }),
);
