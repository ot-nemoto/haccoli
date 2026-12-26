import { expect, test } from "@playwright/test";
import { devContext, SESSION_COOKIE } from "../src/fixture.js";

/**
 * CloudFront が付けるセキュリティヘッダー（docs/design.md §10、packages/infra/lib/web.ts）。
 * 画面の CSP の違反の収集（openPage）は、ヘッダーが無くなったり緩んだりしても気づけないため、
 * デプロイ済みの応答でヘッダーそのものを確かめる。ローカルの SPA（PROVENIX_E2E_BASE_URL）には付かないので省く
 */
test.describe("セキュリティヘッダー", () => {
  test.skip(
    Boolean(process.env.PROVENIX_E2E_BASE_URL),
    "ローカルの SPA には CloudFront のヘッダーが付かない",
  );

  test("画面と API の両方に、決めた CSP と HSTS などが付く", async ({ request }) => {
    const ctx = await devContext();
    const { region } = ctx;
    const csp = [
      "default-src 'self'",
      // 画面は Cognito を直接呼ばない（ログインは API 経由。docs/design.md §17.9）
      `connect-src 'self' https://${ctx.outputs.SubmissionsBucket}.s3.${region}.amazonaws.com`,
      "img-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; ");

    for (const [path, status] of [
      ["/", 200],
      // 画面のルート（SPA の書き換え）と、Cookie のない API（401）
      ["/admin/login", 200],
      ["/api/me", 401],
    ] as const) {
      const res = await request.get(`${ctx.outputs.WebUrl}${path}`, { maxRedirects: 0 });
      expect(res.status(), path).toBe(status);
      const h = res.headers();
      expect(h["content-security-policy"], path).toBe(csp);
      expect(h["strict-transport-security"], path).toBe("max-age=31536000; includeSubDomains");
      expect(h["x-content-type-options"], path).toBe("nosniff");
      expect(h["x-frame-options"], path).toBe("DENY");
      expect(h["referrer-policy"], path).toBe("strict-origin-when-cross-origin");
    }
  });

  test("API Gateway の既定エンドポイントに直接送った要求は、ログインの API も含めて 403（docs/design.md §17.4）", async ({
    request,
  }) => {
    const ctx = await devContext();
    const api = ctx.outputs.ApiEndpoint;
    expect((await request.get(`${api}/api/me`)).status()).toBe(403);
    const start = await request.post(`${api}/api/auth/start`, {
      headers: { "X-Provenix-Request": "1" },
      data: { email: "e2e-nobody@example.com" },
    });
    expect(start.status()).toBe(403);
    // CloudFront を通れば受け付ける（Cookie が無いので 401）
    expect((await request.get(`${ctx.outputs.WebUrl}/api/me`)).status()).toBe(401);
  });

  test("書き込みの要求は、独自のヘッダーが無ければログインの API でも 403（CSRF の対策。§17.6）", async ({
    request,
  }) => {
    const ctx = await devContext();
    const web = ctx.outputs.WebUrl;
    for (const path of ["/api/auth/start", "/api/auth/verify", "/api/auth/logout"]) {
      const res = await request.post(`${web}${path}`, {
        data: { email: "e2e-nobody@example.com" },
      });
      expect(res.status(), path).toBe(403);
    }
    // 独自のヘッダーを付ければ通る（ログアウトはセッションが無くても成功し、Cookie を消す）
    const logout = await request.post(`${web}/api/auth/logout`, {
      headers: { "X-Provenix-Request": "1" },
    });
    expect(logout.status()).toBe(204);
    expect(logout.headers()["set-cookie"]).toMatch(
      new RegExp(`^${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`),
    );
  });

  test("HTTP で開くと HTTPS に転送する", async ({ request }) => {
    const ctx = await devContext();
    const res = await request.get(`${ctx.outputs.WebUrl.replace(/^https:/, "http:")}/`, {
      maxRedirects: 0,
    });
    expect(res.status()).toBe(301);
    expect(res.headers().location).toBe(`${ctx.outputs.WebUrl}/`);
  });
});
