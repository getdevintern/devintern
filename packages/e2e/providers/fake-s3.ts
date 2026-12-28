/**
 * A loopback S3-compatible bucket for artifact-upload tests: path-style
 * `PUT` and `HEAD` of `/<bucket>/<key>`, with every request recorded.
 *
 * Signatures are NOT verified: only the SigV4 `Credential` scope of the
 * `Authorization` header is parsed, so a wrong secret would go unnoticed. A
 * fake also cannot detect drift in the S3 API.
 */

/** The SigV4 `Credential=<id>/<date>/<region>/<service>/aws4_request` scope. */
interface FakeS3Credential {
  accessKeyId: string;
  region: string;
  service: string;
}

interface FakeS3Request {
  method: "PUT" | "HEAD";
  key: string;
  credential: FakeS3Credential;
  /** The `x-amz-security-token` header. */
  sessionToken: string | null;
  contentType: string | null;
  /** The request body; empty for `HEAD`. */
  bytes: Uint8Array;
}

export class FakeS3 {
  readonly requests: FakeS3Request[] = [];
  /** Anything but a signed `PUT` or `HEAD` of an object in this bucket. */
  readonly unexpectedRequests: string[] = [];
  /** Stored objects by key. */
  readonly objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  /** Answer object requests with this status from now on, storing nothing. */
  refuseWith?: 403;

  private readonly server: ReturnType<typeof Bun.serve>;

  constructor(private readonly bucket: string) {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => this.serve(request),
    });
  }

  get endpoint(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }

  private async serve(request: Request): Promise<Response> {
    const { pathname, search } = new URL(request.url);
    const { method } = request;
    const prefix = `/${this.bucket}/`;
    const scope = request.headers
      .get("authorization")
      ?.match(/^AWS4-HMAC-SHA256 Credential=([^/]+)\/\d{8}\/([^/]+)\/([^/]+)\/aws4_request,/);
    if ((method !== "PUT" && method !== "HEAD") || !pathname.startsWith(prefix) || !scope) {
      this.unexpectedRequests.push(`${method} ${pathname}${search}`);
      return new Response(null, { status: 404 });
    }
    const key = decodeURIComponent(pathname.slice(prefix.length));
    const bytes = new Uint8Array(await request.arrayBuffer());
    const contentType = request.headers.get("content-type");
    this.requests.push({
      method,
      key,
      credential: { accessKeyId: scope[1]!, region: scope[2]!, service: scope[3]! },
      sessionToken: request.headers.get("x-amz-security-token"),
      contentType,
      bytes,
    });
    if (this.refuseWith) {
      return new Response(
        "<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>",
        { status: this.refuseWith, headers: { "content-type": "application/xml" } },
      );
    }
    if (method === "PUT") {
      this.objects.set(key, { bytes, contentType: contentType ?? "application/octet-stream" });
      return new Response(null, { headers: { etag: etag(bytes) } });
    }
    const object = this.objects.get(key);
    if (!object) return new Response(null, { status: 404 });
    return new Response(null, {
      headers: {
        "content-length": String(object.bytes.length),
        "content-type": object.contentType,
        etag: etag(object.bytes),
        "last-modified": new Date().toUTCString(),
      },
    });
  }
}

function etag(bytes: Uint8Array): string {
  return `"${Bun.hash(bytes).toString(16)}"`;
}
