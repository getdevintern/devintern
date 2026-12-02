/**
 * Assistant output is untrusted: raw HTML, script URLs and data-URL images
 * must render inert.
 */

import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { Response } from "@/components/ai/response";

function render(markdown: string): string {
  return renderToStaticMarkup(createElement(Response, { mode: "static" }, markdown));
}

test("an injected <img onerror> renders as text, not an element", () => {
  const html = render('Look: <img src=x onerror="alert(1)"> done');
  expect(html).not.toContain("<img");
  expect(html).not.toMatch(/<[^>]+onerror/i);
  expect(html).toContain("&lt;img");
});

test("raw <script> and inline event handlers never become elements", () => {
  const html = render(
    '<script>alert(1)</script>\n\n<a href="https://github.com" onclick="x()">a</a>',
  );
  expect(html).not.toContain("<script");
  expect(html).not.toMatch(/<[^>]+onclick/i);
});

test("a javascript: link is blocked", () => {
  const html = render("[click me](javascript:alert(1))");
  expect(html).not.toContain("javascript:");
  expect(html).not.toMatch(/<a[^>]+href/);
  expect(html).toContain("click me");
});

test("a data: URL image is blocked and loads nothing", () => {
  const html = render("![pixel](data:image/png;base64,iVBORw0KGgo=)");
  expect(html).not.toContain("<img");
  expect(html).not.toContain("data:image");
  expect(html).toContain("Image blocked");
});

test("remote images outside the dashboard API are blocked", () => {
  const html = render("![track](https://evil.example/pixel.png)");
  expect(html).not.toContain("<img");
  expect(html).not.toContain("evil.example");
});

test("links to unknown hosts are blocked; allowed hosts and in-app links stay", () => {
  const blocked = render("[x](https://evil.example/a)");
  expect(blocked).not.toMatch(/href="https:\/\/evil/);
  expect(blocked).not.toContain('data-streamdown="link"');
  expect(blocked).toContain("[blocked]");
  const allowed = render("[pr](https://github.com/acme/web/pull/1) [run](#/runs/42)");
  expect(allowed).not.toContain("[blocked]");
  expect(allowed).toContain("pr");
  expect(allowed).toContain("run");
});

test("markdown formatting still renders", () => {
  const html = render("**bold** and `code`\n\n- item");
  expect(html).toContain('data-streamdown="strong"');
  expect(html).toContain("<code");
  expect(html).toContain("<li");
});
