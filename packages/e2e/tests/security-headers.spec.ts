import { expect, test } from "@playwright/test";
import { devContext } from "../src/fixture.js";

/**
 * CloudFront が付けるセキュリティヘッダー（docs/design.md §10、packages/infra/lib/web.ts）。
 * 画面の CSP の違反の収集（openPage）は、ヘッダーが無くなったり緩んだりしても気づけないため、
 * デプロイ済みの応答でヘッダーそのものを確かめる。ローカルの SPA（HACCOLI_E2E_BASE_URL）には付かないので省く
 */
test.describe("セキュリティヘッダー", () => {
  test.skip(
    Boolean(process.env.HACCOLI_E2E_BASE_URL),
    "ローカルの SPA には CloudFront のヘッダーが付かない",
  );

  test("画面と API の両方に、決めた CSP と HSTS などが付く", async ({ request }) => {
    const ctx = await devContext();
    const { region } = ctx;
    const csp = [
      "default-src 'self'",
      `connect-src 'self' https://cognito-idp.${region}.amazonaws.com https://${ctx.outputs.SubmissionsBucket}.s3.${region}.amazonaws.com`,
      "img-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; ");

    for (const [path, status] of [
      ["/", 200],
      // 画面のルート（SPA の書き換え）と、認証のない API（JWT オーソライザーが 401 を返す）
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

  test("HTTP で開くと HTTPS に転送する", async ({ request }) => {
    const ctx = await devContext();
    const res = await request.get(`${ctx.outputs.WebUrl.replace(/^https:/, "http:")}/`, {
      maxRedirects: 0,
    });
    expect(res.status()).toBe(301);
    expect(res.headers().location).toBe(`${ctx.outputs.WebUrl}/`);
  });
});
