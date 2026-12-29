/**
 * Markdown-to-React renderer for agent report content.
 *
 * Thin wrapper around `react-markdown` + `remark-gfm` + `rehype-sanitize`.
 * Raw HTML is not interpreted (no `rehype-raw`). Links are restricted to
 * http(s)/relative URLs and forced to open in a new tab with safe `rel`.
 * Remote images are disallowed (agent markdown must not trigger external loads).
 */
import type { ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import type { Components, Options } from "react-markdown";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";

import { remarkFolds, remarkImageLinks } from "@/lib/markdown-code-host";
import type { MdastNode } from "@/lib/markdown-code-host";
import { cn } from "@/lib/utils";

/** Same rule as the previous hand-rolled renderer: http(s) or relative only. */
export function isSafeUrl(url: string): boolean {
  const trimmed = url.trim();
  // Relative URLs (no scheme) are safe and resolve against the dashboard origin.
  if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !trimmed.startsWith("//")) {
    return true;
  }
  return /^https?:/i.test(trimmed);
}

function urlTransform(url: string): string {
  return isSafeUrl(url) ? url.trim() : "";
}

/** Strip media tags so agent markdown cannot trigger remote image loads. */
const DISALLOWED_MEDIA_TAGS = new Set(["img", "picture", "source"]);

const sanitizeSchema = {
  ...defaultSchema,
  tagNames: (defaultSchema.tagNames ?? []).filter((tag) => !DISALLOWED_MEDIA_TAGS.has(tag)),
  protocols: {
    ...defaultSchema.protocols,
    href: ["http", "https"],
    // No src protocols — even if a media tag slips through, URLs are stripped.
    src: [],
  },
};

type HastNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  value?: string;
};

function hastText(node: HastNode): string {
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(hastText).join("");
}

/** Copy each column header onto its cells as `data-label` so phones can stack rows as cards. */
function rehypeTableLabels() {
  const visit = (node: HastNode): void => {
    if (node.type === "element" && node.tagName === "table") {
      const rows = (node.children ?? []).flatMap((child) =>
        child.type === "element" && (child.tagName === "thead" || child.tagName === "tbody")
          ? (child.children ?? [])
          : [child],
      );
      const isRow = (n: HastNode) => n.type === "element" && n.tagName === "tr";
      const cells = (row: HastNode) =>
        (row.children ?? []).filter((c) => c.type === "element" && /^t[hd]$/.test(c.tagName ?? ""));
      const header = rows.find(isRow);
      const labels = header ? cells(header).map((c) => hastText(c).trim()) : [];
      for (const row of rows.filter(isRow)) {
        cells(row).forEach((cell, index) => {
          if (cell.tagName === "td" && labels[index]) {
            cell.properties = { ...cell.properties, dataLabel: labels[index] };
          }
        });
      }
    }
    for (const child of node.children ?? []) visit(child);
  };
  return visit;
}

const headingSizes: Record<number, string> = {
  1: "mt-6 mb-2 text-base font-semibold tracking-tight text-foreground",
  2: "mt-5 mb-1.5 text-[0.9375rem] font-semibold tracking-tight text-foreground",
  3: "mt-4 mb-1 text-sm font-semibold text-foreground",
  4: "mt-3 mb-1 text-sm font-medium text-foreground",
  5: "mt-3 mb-0.5 text-[0.8125rem] font-medium text-muted-foreground",
  6: "mt-3 mb-0.5 text-xs font-medium text-muted-foreground",
};

const inlineCodeClass =
  "rounded border border-border bg-raised px-1 py-px font-mono text-[0.85em] break-words text-foreground";

const linkProps = {
  target: "_blank",
  rel: "noreferrer noopener",
  className: "text-primary underline-offset-2 hover:underline",
};

const components: Components = {
  h1: ({ children }) => <h1 className={headingSizes[1]}>{children}</h1>,
  h2: ({ children }) => <h2 className={headingSizes[2]}>{children}</h2>,
  h3: ({ children }) => <h3 className={headingSizes[3]}>{children}</h3>,
  h4: ({ children }) => <h4 className={headingSizes[4]}>{children}</h4>,
  h5: ({ children }) => <h5 className={headingSizes[5]}>{children}</h5>,
  h6: ({ children }) => <h6 className={headingSizes[6]}>{children}</h6>,
  p: ({ children }) => <p className="my-2 whitespace-pre-wrap break-words">{children}</p>,
  pre: ({ children }) => (
    <pre className="my-3 overflow-x-auto rounded-md border border-border bg-muted p-3 font-mono text-xs leading-relaxed">
      {children}
    </pre>
  ),
  code: ({ className, children }) => {
    // Fenced blocks get `language-*` from remark; inline code does not.
    if (className) {
      return <code className={className}>{children}</code>;
    }
    return <code className={inlineCodeClass}>{children}</code>;
  },
  ul: ({ children, className }) => (
    <ul
      className={
        className?.includes("contains-task-list")
          ? "my-2 list-none space-y-1 pl-0"
          : "my-2 list-disc space-y-1 pl-5 marker:text-subtle-foreground"
      }
    >
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol className="my-2 list-decimal space-y-1 pl-5 marker:text-subtle-foreground">{children}</ol>
  ),
  li: ({ children, className }) => {
    if (className?.includes("task-list-item")) {
      return <li className="list-none">{children}</li>;
    }
    return <li>{children}</li>;
  },
  input: ({ checked, type }) => {
    if (type !== "checkbox") return null;
    return (
      <span
        className={
          "mr-1.5 inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm border align-text-bottom text-[0.65rem] " +
          (checked
            ? "border-primary bg-primary text-primary-foreground"
            : "border-border bg-background")
        }
        aria-hidden
      >
        {checked ? "✓" : ""}
      </span>
    );
  },
  blockquote: ({ children }) => (
    <blockquote className="my-2 border-l-2 border-border pl-3 italic text-muted-foreground">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-4 border-border" />,
  strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  a: ({ href, children }) => {
    // urlTransform / sanitize strip unsafe schemes to "" — show label only.
    if (!href) {
      return children;
    }
    return (
      <a href={href} {...linkProps}>
        {children}
      </a>
    );
  },
  // Defense in depth: never render media even if sanitize tags slip through.
  img: ({ alt }) => (alt ? <span>{alt}</span> : null),
  table: ({ children }) => (
    <div className="md-table-wrap my-3 overflow-x-auto rounded-md border border-border">
      <table
        role="table"
        className="md-table w-full min-w-[30rem] border-collapse text-left text-xs"
      >
        {children}
      </table>
    </div>
  ),
  thead: ({ children }) => (
    <thead role="rowgroup" className="md-thead">
      {children}
    </thead>
  ),
  tbody: ({ children }) => <tbody role="rowgroup">{children}</tbody>,
  tr: ({ children }) => (
    <tr role="row" className="md-tr">
      {children}
    </tr>
  ),
  th: ({ children }) => (
    <th
      role="columnheader"
      className="border-b border-border bg-muted px-3 py-2 align-top font-medium whitespace-nowrap text-foreground"
    >
      {children}
    </th>
  ),
  td: (props) => (
    <td
      role="cell"
      data-label={(props as { "data-label"?: string })["data-label"]}
      className="min-w-[11rem] border-t border-border px-3 py-2 align-top leading-snug [overflow-wrap:normal] first:min-w-[8rem]"
    >
      {props.children}
    </td>
  ),
  del: ({ children }) => <del className="text-muted-foreground line-through">{children}</del>,
};

const rendererProps = {
  remarkPlugins: [remarkGfm],
  rehypePlugins: [[rehypeSanitize, sanitizeSchema], rehypeTableLabels],
  urlTransform,
  components,
} satisfies Options;

export function Markdown({ children }: { children: string }) {
  return (
    <div className="max-w-[72ch] text-[0.875rem] leading-[1.6] text-foreground/90 [&>:first-child]:mt-0 [&>:last-child]:mb-0">
      <ReactMarkdown {...rendererProps}>{children}</ReactMarkdown>
    </div>
  );
}

/** Show HTML-looking text (`List<string>`, `<repo>`) literally; comments stay hidden. */
function remarkLiteralHtml() {
  const visit = (node: MdastNode): void => {
    node.children = node.children?.map((child) => {
      if (child.type !== "html" || child.value?.startsWith("<!--")) {
        visit(child);
        return child;
      }
      const text = { type: "text", value: child.value };
      // A block of HTML needs its own paragraph to keep it apart from its neighbors.
      return ["root", "blockquote", "listItem", "foldBody"].includes(node.type)
        ? { type: "paragraph", children: [text] }
        : text;
    });
  };
  return visit;
}

const textPlugins = [remarkGfm, remarkLiteralHtml];
const codeHostPlugins = [remarkGfm, remarkFolds, remarkImageLinks, remarkLiteralHtml];

/**
 * Markdown for short agent-written prose (goals, questions, findings). It takes
 * its size and color from the surrounding element, and keeps HTML-looking text
 * visible. `codeHost` is for PR descriptions and comments: `<details>` blocks
 * fold, and images show as links.
 */
export function MarkdownText({
  children,
  className,
  codeHost = false,
}: {
  children: string;
  className?: string;
  codeHost?: boolean;
}) {
  return (
    <div
      className={cn("min-w-0 break-words [&>:first-child]:mt-0 [&>:last-child]:mb-0", className)}
    >
      <ReactMarkdown {...rendererProps} remarkPlugins={codeHost ? codeHostPlugins : textPlugins}>
        {children}
      </ReactMarkdown>
    </div>
  );
}

/**
 * A backtick code span (groups 1-2), or a `[label](url)` link that is not an
 * image (3-4). The target must be http(s) or start with `/`, `./` or `#/`, so
 * code such as `handlers[type](event)` is not read as a link.
 */
const CODE_OR_LINK =
  /(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)|(?<!!)\[([^\]\n]+)\]\(((?:https?:\/\/|#\/|\.\/|\/(?![/\\]))[^()\s]*)\)/gi;

/**
 * For generated strings that carry error text, paths and globs (warnings,
 * events, summaries, reasons): formats code spans and links, and leaves every
 * other character as written, so `__init__.py`, `src/*.ts` or a leading `1.`
 * survive. Renders no wrapper; the parent controls whitespace.
 */
export function CodeAndLinks({ children }: { children: string }) {
  const parts: ReactNode[] = [];
  let end = 0;
  for (const match of children.matchAll(CODE_OR_LINK)) {
    const [source, , code, label, url] = match;
    parts.push(children.slice(end, match.index));
    parts.push(
      url ? (
        <a key={match.index} href={url} {...linkProps}>
          {label}
        </a>
      ) : (
        <code key={match.index} className={inlineCodeClass}>
          {code}
        </code>
      ),
    );
    end = match.index + source.length;
  }
  parts.push(children.slice(end));
  return parts;
}
