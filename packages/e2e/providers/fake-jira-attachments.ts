/** Issue attachments of the fake Jira server (`fake-jira.ts`). */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** A chunked body without `Content-Length`; the fake counts what it has sent. */
export interface FakeEndlessBody {
  /** Where the fake gives up, so a client without a size limit still finishes. */
  capBytes: number;
  sentBytes: number;
}

/**
 * How the content route answers: with bytes, a redirect to the media CDN, an
 * error, a body that stops after a few bytes, or one sent in chunks up to a cap.
 */
type FakeJiraContent =
  | { bytes: Uint8Array<ArrayBuffer> }
  | { redirect: string }
  | { status: number }
  | { stalled: { onStall: () => void } }
  | { endless: FakeEndlessBody };

interface FakeJiraAttachment {
  id: string;
  filename: string;
  mimeType: string;
  /** Content URL as Jira reports it in `fields.attachment[].content`. */
  url: string;
  content: FakeJiraContent;
}

export interface FakeJiraAttachmentInput {
  filename: string;
  content: FakeJiraContent;
  /** Issue that lists the attachment; without one it is only reachable by URL. */
  issueKey?: string;
  mimeType?: string;
  /** What precedes `/rest/api` in the content URL (default: this fake's URL). */
  base?: string;
  /** REST version in the content URL (default 3). */
  version?: 2 | 3;
}

export class FakeJiraAttachments {
  /** Path of every metadata and content request for a known attachment, in order. */
  readonly requests: string[] = [];

  private readonly byId = new Map<string, FakeJiraAttachment>();
  private readonly idsByIssue = new Map<string, string[]>();

  constructor(private readonly siteUrl: () => string) {}

  add(input: FakeJiraAttachmentInput): { id: string; url: string } {
    const id = String(30_000 + this.byId.size);
    const path = `/rest/api/${input.version ?? 3}/attachment/content/${id}`;
    const url = `${input.base ?? this.siteUrl()}${path}`;
    const { filename, content, mimeType = "application/octet-stream" } = input;
    this.byId.set(id, { id, filename, mimeType, url, content });
    if (input.issueKey) this.listOn(input.issueKey, id);
    return { id, url };
  }

  /** List an attachment on an issue created after it, so the description can embed it. */
  listOn(issueKey: string, id: string): void {
    this.idsByIssue.set(issueKey, [...(this.idsByIssue.get(issueKey) ?? []), id]);
  }

  /** `attachment` issue field; absent while the issue has none, as other tests expect. */
  issueFields(key: string): { attachment?: Array<Record<string, unknown>> } {
    const ids = this.idsByIssue.get(key);
    return ids ? { attachment: ids.map((id) => this.payload(this.byId.get(id)!)) } : {};
  }

  /**
   * `GET /rest/api/{2,3}/attachment/{id}` and `.../attachment/content/{id}`.
   *
   * @returns `undefined` for any other request, including an unknown id
   */
  route(request: Request): Response | undefined {
    const path = new URL(request.url).pathname;
    const match = path.match(/^\/rest\/api\/[23]\/attachment\/(content\/)?(\d+)$/);
    const attachment = match?.[2] ? this.byId.get(match[2]) : undefined;
    if (!match || !attachment || request.method !== "GET") return undefined;
    this.requests.push(path);
    if (!match[1]) return Response.json(this.payload(attachment));
    const { content } = attachment;
    if ("redirect" in content) {
      return new Response(null, { status: 303, headers: { location: content.redirect } });
    }
    if ("status" in content) {
      return Response.json({ errorMessages: ["Attachment unavailable"] }, content);
    }
    const headers = { "content-type": attachment.mimeType };
    if ("stalled" in content) return new Response(stalledBody(content.stalled), { headers });
    if ("endless" in content) return new Response(endlessBody(content.endless), { headers });
    return new Response(content.bytes, { headers });
  }

  private payload({ id, filename, mimeType, url, content }: FakeJiraAttachment) {
    return {
      id,
      filename,
      mimeType,
      size: "bytes" in content ? content.bytes.length : 1,
      content: url,
      created: "2026-01-01T00:00:00.000+0000",
      author: { displayName: "E2E Reporter" },
    };
  }
}

/** A few bytes, then nothing until the client or `server.stop(true)` closes it. */
function stalledBody({ onStall }: { onStall: () => void }): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      onStall();
    },
  });
}

/** One reused buffer, pulled only as fast as the client reads, until it disconnects. */
function endlessBody(body: FakeEndlessBody): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(64 * 1024);
  return new ReadableStream({
    pull(controller) {
      if (body.sentBytes >= body.capBytes) return controller.close();
      body.sentBytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
}

/**
 * A media host that declares `declaredBytes` but sends only a few of them.
 * Uses `node:http` because `Bun.serve` drops a `Content-Length` that differs
 * from the body. Reach it through `redirect` content, as the CDN is reached.
 */
export async function startDeclaredSizeHost(declaredBytes: number) {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(200, { "content-length": declaredBytes });
    response.write("abc");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/file`,
    requests: () => requests,
    stop(): void {
      server.closeAllConnections();
      server.close();
    },
  };
}

/**
 * Render `![alt](url)` as the `<img>` Jira produces for an embedded attachment.
 * Only attachment content URLs count, so other text renders as before.
 */
export function renderEmbeddedAttachments(html: string): string {
  return html.replace(
    /!\[([^\]]*)\]\(([^)\s]*\/rest\/api\/[23]\/attachment\/content\/\d+)\)/g,
    '<img src="$2" alt="$1">',
  );
}
