/**
 * Remark plugins for text written on a code host (PR descriptions, comments).
 * They work on the Markdown tree only: `<details>` tags become a fold node and
 * images become links. All other HTML is left for `remarkLiteralHtml`.
 */

export type MdastNode = {
  type: string;
  value?: string;
  alt?: string | null;
  url?: string;
  children?: MdastNode[];
  data?: { hName?: string };
  [field: string]: unknown;
};

type FoldTag = "open" | "close" | "summary" | "summaryEnd";
/** One step of a container's content: a node, or a fold tag with its source node. */
type Item = { tag?: FoldTag; node: MdastNode };
type Fold = { label?: string; body: MdastNode[] };

/** Containers of blocks, where a `<details>` can hold the blocks that follow it. */
const BLOCK_CONTAINERS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);

/** A comment, a code span, or a tag (name in group 1; quoted attributes may contain `>`). */
const HTML_TOKEN =
  /<!--[\s\S]*?(?:-->|$)|`[^`\n]*`|<(\/?[a-z][a-z0-9-]*)(?:\s(?:"[^"]*"|'[^']*'|[^"'<>])*)?\/?>/gi;

const FOLD_TAGS: Partial<Record<string, FoldTag>> = {
  details: "open",
  "/details": "close",
  summary: "summary",
  "/summary": "summaryEnd",
};

/** Formatting a label may carry. Other tags stay visible in it, as in the text. */
const LABEL_MARKUP =
  /<!--[\s\S]*?(?:-->|$)|<\/?(?:b|strong|i|em|u|s|del|code|kbd|samp|sub|sup|small|span|h[1-6]|p|br)(?:\s[^<>]*)?\/?>/gi;

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&nbsp;": " ",
};

function plainText(node: MdastNode): string {
  if (node.type === "html") {
    return (node.value ?? "")
      .replace(LABEL_MARKUP, " ")
      .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity] ?? entity);
  }
  if (node.type === "break") return " ";
  return node.value ?? node.alt ?? (node.children ?? []).map(plainText).join("");
}

function labelOf(nodes: MdastNode[]): string {
  return nodes.map(plainText).join(" ").replace(/\s+/g, " ").trim();
}

/** Split an HTML node at its fold tags; `undefined` when it has none. */
function splitHtml(node: MdastNode): Item[] | undefined {
  const source = node.value ?? "";
  const items: Item[] = [];
  let end = 0;
  let found = false;
  const pushHtml = (value: string) => {
    if (value.trim()) items.push({ node: { type: "html", value: value.trim() } });
  };
  for (const match of source.matchAll(HTML_TOKEN)) {
    const tag = FOLD_TAGS[match[1]?.toLowerCase() ?? ""];
    const comment = match[0].startsWith("<!--");
    if (!tag && !comment) continue;
    pushHtml(source.slice(end, match.index));
    items.push({ tag, node: { type: "html", value: match[0] } });
    end = match.index + match[0].length;
    found ||= tag !== undefined;
  }
  pushHtml(source.slice(end));
  return found ? items : undefined;
}

/** Drop the whitespace a tag leaves at the edges of the text around it. */
function trimmedParagraph(children: MdastNode[]): MdastNode | undefined {
  const nodes = [...children];
  const first = nodes[0];
  if (first?.type === "text") nodes[0] = { ...first, value: first.value?.trimStart() };
  const last = nodes.at(-1);
  if (last?.type === "text") nodes[nodes.length - 1] = { ...last, value: last.value?.trimEnd() };
  const visible = nodes.some((node) => node.type !== "break" && node.value !== "");
  return visible ? { type: "paragraph", children: nodes } : undefined;
}

/** Split a paragraph at the fold tags written inside its text. */
function splitParagraph(node: MdastNode): Item[] | undefined {
  const items: Item[] = [];
  let run: MdastNode[] = [];
  let found = false;
  const flush = () => {
    const paragraph = trimmedParagraph(run);
    if (paragraph) items.push({ node: paragraph });
    run = [];
  };
  for (const child of node.children ?? []) {
    const split = child.type === "html" ? splitHtml(child) : undefined;
    if (!split) {
      run.push(child);
      continue;
    }
    found = true;
    flush();
    items.push(...split);
  }
  flush();
  return found ? items : undefined;
}

function toItems(node: MdastNode): Item[] {
  const split =
    node.type === "html"
      ? splitHtml(node)
      : node.type === "paragraph"
        ? splitParagraph(node)
        : undefined;
  return split ?? [{ node }];
}

/**
 * Read the label after a `<summary>` at `start`. Without a `</summary>` before
 * the next fold tag, only the text right after the tag is the label.
 */
function readSummary(items: Item[], start: number): { label: string; next: number } {
  let end = start;
  while (end < items.length && !items[end]!.tag) end++;
  if (items[end]?.tag === "summaryEnd") {
    return { label: labelOf(items.slice(start, end).map((item) => item.node)), next: end + 1 };
  }
  const next = Math.min(start + 1, end);
  return { label: labelOf(items.slice(start, next).map((item) => item.node)), next };
}

function foldNode({ label, body }: Fold): MdastNode {
  return {
    type: "fold",
    data: { hName: "details" },
    children: [
      {
        type: "foldSummary",
        data: { hName: "summary" },
        children: [{ type: "text", value: label || "Details" }],
      },
      { type: "foldBody", data: { hName: "div" }, children: body },
    ],
  };
}

/**
 * Turn `<details>` blocks into collapsed folds. One without a closing tag holds
 * the rest of its container: the whole text at the top level, or the list item
 * or quote it starts in.
 */
export function remarkFolds() {
  // Folds that ended with their list item or quote. A `</details>` written after
  // that container belongs to one of them, so it is dropped instead of shown.
  let endedEarly = 0;

  /** Returns how many of the `outer` open folds were closed from inside `parent`. */
  const visit = (parent: MdastNode, outer: number): number => {
    if (!parent.children) return 0;
    const isContainer = BLOCK_CONTAINERS.has(parent.type);
    const items = isContainer
      ? parent.children.flatMap(toItems)
      : parent.children.map((node): Item => ({ node }));
    const result: MdastNode[] = [];
    const open: Fold[] = [];
    let closedOuter = 0;
    const add = (node: MdastNode) => (open.at(-1)?.body ?? result).push(node);
    const close = () => {
      const fold = open.pop();
      if (fold) add(foldNode(fold));
      else closedOuter++;
    };

    for (let index = 0; index < items.length; index++) {
      const { tag, node } = items[index]!;
      const fold = open.at(-1);
      if (tag === "open") {
        open.push({ body: [] });
      } else if (tag === "summary" && fold && fold.label === undefined) {
        const { label, next } = readSummary(items, index + 1);
        fold.label = label;
        index = next - 1;
      } else if (tag === "close" && open.length + outer - closedOuter > 0) {
        close();
      } else if (tag === "close" && endedEarly > 0) {
        endedEarly--;
      } else {
        const closed = tag ? 0 : visit(node, open.length + outer - closedOuter);
        add(node);
        for (let count = 0; count < closed; count++) close();
      }
    }
    if (parent.type !== "root") endedEarly += open.length;
    while (open.length > 0) close();
    parent.children = result;
    return closedOuter;
  };

  return (tree: MdastNode): void => {
    endedEarly = 0;
    visit(tree, 0);
  };
}

/** Show each image as a link to it, so nothing is loaded from the page. */
export function remarkImageLinks() {
  const visit = (node: MdastNode, inLink: boolean): void => {
    node.children = node.children?.map((child) => {
      if (child.type !== "image" && child.type !== "imageReference") {
        visit(child, inLink || child.type === "link" || child.type === "linkReference");
        return child;
      }
      const alt = child.alt?.trim();
      const label = { type: "text", value: alt ? `Image: ${alt}` : "Image" };
      // Links cannot nest: `[![alt](image)](page)` keeps its link to the page.
      if (inLink) return label;
      return child.type === "image"
        ? { type: "link", url: child.url, children: [label] }
        : { ...child, type: "linkReference", children: [label] };
    });
  };
  return (tree: MdastNode): void => visit(tree, false);
}
