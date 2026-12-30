/** `<details>` folds and image links in PR descriptions and comments. */

import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { MarkdownText } from "@/lib/markdown";

/** Rendered HTML without classes, so structure is easy to compare. */
function render(md: string, codeHost = true): string {
  return renderToStaticMarkup(<MarkdownText codeHost={codeHost}>{md}</MarkdownText>)
    .replace(/ class="[^"]*"/g, "")
    .replace(/^<div>|<\/div>$/g, "")
    .replaceAll("\n", "");
}

const fold = (label: string, body: string) =>
  `<details><summary>${label}</summary><div>${body}</div></details>`;
const link = (url: string, label: string) =>
  `<a href="${url}" target="_blank" rel="noreferrer noopener">${label}</a>`;

test("a closed block folds its markdown, and what follows stays outside", () => {
  expect(
    render("Before\n\n<details>\n<summary>Show artifact</summary>\n\n**x**\n\n</details>\n\nAfter"),
  ).toBe(`<p>Before</p>${fold("Show artifact", "<p><strong>x</strong></p>")}<p>After</p>`);
});

test("an unclosed block folds everything to the end, even when cut inside a fence or summary", () => {
  expect(render("<details>\n<summary>Log</summary>\n\na\n\nb")).toBe(
    fold("Log", "<p>a</p><p>b</p>"),
  );
  expect(render('<details>\n<summary>Log</summary>\n\n```\n{"a": 1')).toBe(
    fold("Log", "<pre><code>{&quot;a&quot;: 1</code></pre>"),
  );
  expect(render("<details>\n<summary>Show arti")).toBe(fold("Show arti", ""));
  expect(render("<details><summary>Log\n\nbody\n\n</details>\n\nAfter")).toBe(
    `${fold("Log", "<p>body</p>")}<p>After</p>`,
  );
});

test("nested blocks nest, and two blocks stay apart", () => {
  expect(
    render(
      "<details><summary>A</summary>\n\na\n\n<details><summary>B</summary>\n\nb\n\n</details>\n\nc\n\n</details>",
    ),
  ).toBe(fold("A", `<p>a</p>${fold("B", "<p>b</p>")}<p>c</p>`));
  expect(
    render(
      "<details><summary>A</summary>\n\na\n\n</details>\n<details><summary>B</summary>\n\nb\n\n</details>",
    ),
  ).toBe(fold("A", "<p>a</p>") + fold("B", "<p>b</p>"));
});

test("a missing or empty summary is labelled Details", () => {
  expect(render("<details>\n\nx\n\n</details>")).toBe(fold("Details", "<p>x</p>"));
  expect(render("<details open><summary> </summary>\n\nx\n\n</details>")).toBe(
    fold("Details", "<p>x</p>"),
  );
});

test("a summary label is plain text", () => {
  expect(
    render("<details><summary><b>A &amp; B</b> <img src=x onerror=y></summary>\n\nx\n\n</details>"),
  ).toBe(fold("A &amp; B &lt;img src=x onerror=y&gt;", "<p>x</p>"));
  expect(render("<details>\n<summary>\n\n### Big *title*\n\n</summary>\n\nx\n\n</details>")).toBe(
    fold("Big title", "<p>x</p>"),
  );
});

test("blocks inside a list item or a quote stay in it", () => {
  expect(
    render("- one\n\n  <details><summary>A</summary>\n\n  a\n\n  </details>\n- two"),
  ).toContain(fold("A", "<p>a</p>"));
  expect(render("> <details><summary>A</summary>\n>\n> a\n\nAfter")).toBe(
    `<blockquote>${fold("A", "<p>a</p>")}</blockquote><p>After</p>`,
  );
  // The closing tag is outside the item that holds the block.
  const outdented = render("- <details><summary>A</summary>\n\n  a\n\n</details>\n\nAfter");
  expect(outdented).toContain(fold("A", "<p>a</p>"));
  expect(outdented).toEndWith("</ul><p>After</p>");
});

test("a closing tag inside a list item closes the block around the list", () => {
  expect(render("<details><summary>A</summary>\n\n- a\n\n  </details>\n\nAfter")).toBe(
    `${fold("A", "<ul><li><p>a</p></li></ul>")}<p>After</p>`,
  );
});

test("tags in the middle of a line split the paragraph", () => {
  expect(render("See <details><summary>A *b*</summary> text **c** </details> end")).toBe(
    `<p>See</p>${fold("A b", "<p>text <strong>c</strong></p>")}<p>end</p>`,
  );
  expect(render("<details><summary>A</summary>\nraw <b>x</b>\n</details>")).toBe(
    fold("A", "<p>raw &lt;b&gt;x&lt;/b&gt;</p>"),
  );
});

test("details in code, comments and attributes is not a fold", () => {
  expect(render("```html\n<details>\n<summary>A</summary>\n</details>\n```")).toBe(
    '<pre><code class="language-html">&lt;details&gt;&lt;summary&gt;A&lt;/summary&gt;&lt;/details&gt;</code></pre>'.replace(
      ' class="language-html"',
      "",
    ),
  );
  expect(render("Use `<details>` here")).toBe("<p>Use <code>&lt;details&gt;</code> here</p>");
  expect(render("<!-- <details> -->\n\nx")).toBe("<p>x</p>");
  expect(render('<a title="<details>">x</a>')).not.toContain("<details");
});

test("stray tags and other raw HTML stay visible as text", () => {
  expect(render("a\n\n</details>")).toBe("<p>a</p><p>&lt;/details&gt;</p>");
  const html = render(
    "<details><summary>A</summary>\n<script>x()</script>\n\n<iframe src=x></iframe>\n\n</details>",
  );
  expect(html).toBe(
    fold("A", "<p>&lt;script&gt;x()&lt;/script&gt;</p><p>&lt;iframe src=x&gt;&lt;/iframe&gt;</p>"),
  );
});

test("an image is a link labelled with its alt text", () => {
  expect(render("![Off state](https://h.example/a.png)")).toBe(
    `<p>${link("https://h.example/a.png", "Image: Off state")}</p>`,
  );
  expect(render("![](https://h.example/a.png)")).toBe(
    `<p>${link("https://h.example/a.png", "Image")}</p>`,
  );
  expect(render("![Ref][r]\n\n[r]: https://h.example/a.png")).toBe(
    `<p>${link("https://h.example/a.png", "Image: Ref")}</p>`,
  );
  expect(render("[![CI](https://h.example/b.svg)](https://h.example/run)")).toBe(
    `<p>${link("https://h.example/run", "Image: CI")}</p>`,
  );
});

test("an image with an unsafe URL shows its label only", () => {
  for (const url of ["javascript:alert(1)", "data:image/png;base64,AA", "//evil.example/a.png"]) {
    expect(render(`![Shot](${url})`)).toBe("<p>Image: Shot</p>");
  }
});

test("other markdown text keeps showing the tags and dropping images", () => {
  const html = render("<details>\n\n![Shot](https://h.example/a.png)\n\n</details>", false);
  expect(html).toBe("<p>&lt;details&gt;</p><p></p><p>&lt;/details&gt;</p>");
});
