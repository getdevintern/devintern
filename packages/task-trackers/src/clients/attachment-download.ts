/** Largest attachment a run downloads. */
export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
/** Most attachment bytes one run downloads and keeps, over all files. */
export const MAX_RUN_ATTACHMENT_BYTES = 500 * 1024 * 1024;
/** Longest one attachment may take, from the request to the end of the body. */
export const ATTACHMENT_TIMEOUT_MS = 5 * 60 * 1000;

export interface AttachmentLimits {
  maxFileBytes: number;
  maxRunBytes: number;
  timeoutMs: number;
}

/** An attachment was skipped because it passed a size or time limit. */
export class AttachmentLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttachmentLimitError";
  }
}

function formatSize(bytes: number): string {
  const megabytes = bytes / (1024 * 1024);
  return megabytes >= 1 ? `${Math.round(megabytes)} MB` : `${bytes} bytes`;
}

function formatDuration(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)}-minute` : `${ms / 1000}-second`;
}

/**
 * Read a response body, counting bytes as they arrive because `Content-Length`
 * can be missing or wrong. The body is cancelled when it is refused or `signal`
 * aborts.
 *
 * @param refusal - The error for a body of this many bytes, if that is too many.
 * @throws The refusal, or the abort reason of `signal`.
 */
async function readBody(
  response: Response,
  refusal: (bytes: number) => AttachmentLimitError | undefined,
  signal: AbortSignal,
): Promise<ArrayBuffer> {
  const reader = response.body?.getReader();
  // Not awaited: a stalled source may never confirm that it was cancelled.
  const cancel = () => void reader?.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    const declared = refusal(Number(response.headers.get("content-length")));
    if (declared) throw declared;

    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      // Cancelling ends a pending read like the end of the body does.
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      const refused = refusal(size);
      if (refused) throw refused;
      chunks.push(value);
    }

    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes.buffer;
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/**
 * The size and time limits for the attachments of one run. Pass the same budget
 * to every download of the run, so the run total holds across all of them.
 */
export class AttachmentBudget {
  private readonly limits: AttachmentLimits;
  private usedBytes = 0;
  private readonly skipped = new Set<string>();

  constructor(limits: Partial<AttachmentLimits> = {}) {
    this.limits = {
      maxFileBytes: MAX_ATTACHMENT_BYTES,
      maxRunBytes: MAX_RUN_ATTACHMENT_BYTES,
      timeoutMs: ATTACHMENT_TIMEOUT_MS,
      ...limits,
    };
  }

  /**
   * Request one attachment and read it within the limits. Only complete files
   * count towards the run total.
   *
   * @param request - Sends the request with `signal` and throws on a response
   *   that is not the file.
   * @throws {AttachmentLimitError} When a limit is passed.
   */
  async download(request: (signal: AbortSignal) => Promise<Response>): Promise<ArrayBuffer> {
    const { timeoutMs } = this.limits;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Raced as well as signalled: a retry backoff or token refresh inside
    // `request` does not listen to the signal.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new AttachmentLimitError(
          `not finished within the ${formatDuration(timeoutMs)} limit per file`,
        );
        reject(error);
        controller.abort(error);
      }, timeoutMs);
    });
    const read = async () =>
      readBody(await request(controller.signal), (bytes) => this.refusal(bytes), controller.signal);
    try {
      const bytes = await Promise.race([read(), timeout]);
      this.usedBytes += bytes.byteLength;
      return bytes;
    } finally {
      clearTimeout(timer);
      // Drops the unread body of a response that `request` refused.
      controller.abort();
    }
  }

  /**
   * Remember that an attachment passed a limit, so that another link to it does
   * not download and report it again. Other errors are not remembered.
   *
   * @param key - Identifies the attachment within its tracker.
   * @returns Whether `error` is a passed limit.
   */
  markSkipped(key: string, error: unknown): boolean {
    if (!(error instanceof AttachmentLimitError)) return false;
    this.skipped.add(key);
    return true;
  }

  /** Whether {@link markSkipped} recorded this attachment. */
  isSkipped(key: string): boolean {
    return this.skipped.has(key);
  }

  private refusal(bytes: number): AttachmentLimitError | undefined {
    const { maxFileBytes, maxRunBytes } = this.limits;
    if (bytes > maxFileBytes) {
      return new AttachmentLimitError(`larger than the ${formatSize(maxFileBytes)} limit per file`);
    }
    if (this.usedBytes + bytes > maxRunBytes) {
      return new AttachmentLimitError(
        `over the ${formatSize(maxRunBytes)} limit for all attachments of a run`,
      );
    }
    return undefined;
  }
}

/** `fetch` that is aborted by `signal`, for `fetchWithPinnedAuth`. */
export function fetchWithSignal(
  signal: AbortSignal,
): (url: string, init: RequestInit) => Promise<Response> {
  return (url, init) => fetch(url, { ...init, signal });
}
