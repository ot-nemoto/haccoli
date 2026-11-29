import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown.js";

/**
 * 候補者が書いた記述回答は、採点者・管理者の画面で Markdown として表示する（docs/design.md §10）。
 * 利用者をまたぐ XSS にならないよう、生の HTML と危険な URL を出力しないことを確かめる
 */
const render = (text: string) => renderToStaticMarkup(createElement(Markdown, null, text));

describe("Markdown の表示", () => {
  it("生の HTML は要素にせず、出力しない", () => {
    const html = render(
      [
        "前<img src=x onerror=alert(1)>後",
        "",
        "<script>alert(1)</script>",
        "",
        '<a href="https://example.com" onclick="alert(1)">x</a>',
        "",
        '<iframe src="https://example.com"></iframe>',
      ].join("\n"),
    );
    expect(html).not.toMatch(/<img|<script|<iframe|onerror|onclick/i);
    expect(html).toContain("前");
  });

  it.each([
    ["javascript:", "[x](javascript:alert(1))"],
    ["大文字・空白混じりの javascript:", "[x]( JaVaScRiPt:alert(1))"],
    ["vbscript:", "[x](vbscript:msgbox(1))"],
    ["data:", "[x](data:text/html,<script>alert(1)</script>)"],
    ["画像の javascript:", "![x](javascript:alert(1))"],
    ["自動リンク", "<javascript:alert(1)>"],
  ])("%s の URL はリンク・画像の URL にしない", (_, text) => {
    const html = render(text);
    // リンク・画像の URL として出さない（表示される文字として残るのは害がない）
    expect(html).not.toMatch(/(href|src)="[^"]*(javascript|vbscript|data):/i);
    expect(html).not.toMatch(/<script/i);
  });

  it("通常のリンクは別タブで開き、開いた先から元の画面を操作させない", () => {
    expect(render("[資料](https://example.com/a)")).toContain(
      '<a href="https://example.com/a" target="_blank" rel="noopener noreferrer">資料</a>',
    );
  });

  it("Markdown の書式は表示する", () => {
    expect(render("**太字** と `code`")).toContain("<strong>太字</strong>");
  });
});
