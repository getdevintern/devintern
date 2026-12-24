import { readFileSync } from "fs";
import { Utils } from "../../utils";
import { normalizeCodeHostUrl } from "../provider";
import { errorDetailOf } from "./response-schemas";

export interface GitLabApiOptions {
  token: string;
  /** Browser instance root, including any relative installation path. */
  instanceUrl: string;
  caFile?: string;
  proxy?: string;
}

/** Minimal GitLab REST transport that honors the code-host CA bundle and proxy. */
export class GitLabApi {
  readonly instanceUrl: string;
  private ca?: string;

  constructor(private options: GitLabApiOptions) {
    this.instanceUrl = normalizeCodeHostUrl(options.instanceUrl);
    if (options.caFile) this.ca = readFileSync(options.caFile, "utf8");
  }

  async request(
    path: string,
    init: RequestInit = {},
    retry?: { maxRetries?: number },
  ): Promise<Response> {
    const isForm = init.body instanceof FormData;
    return await Utils.fetchWithRetry(
      `${this.instanceUrl}/api/v4${path}`,
      {
        ...init,
        headers: {
          "PRIVATE-TOKEN": this.options.token,
          Accept: "application/json",
          // multipart bodies must keep their generated boundary header
          ...(isForm || init.body === undefined ? {} : { "Content-Type": "application/json" }),
          ...init.headers,
        },
        ...(this.ca ? { tls: { ca: this.ca } } : {}),
        ...(this.options.proxy ? { proxy: this.options.proxy } : {}),
      } as RequestInit,
      retry,
    );
  }

  /** The JSON body of a successful request, unparsed: callers validate it. */
  async json<_Unparsed = unknown>(
    path: string,
    init: RequestInit = {},
    retry?: { maxRetries?: number },
  ): Promise<unknown> {
    const response = await this.request(path, init, retry);
    if (!response.ok)
      throw new Error(`${path.split("?")[0]} → ${await gitLabErrorMessage(response)}`);
    const body: unknown = await response.json();
    return body;
  }
}

/** Extract GitLab's error detail without echoing large response bodies. */
export async function gitLabErrorMessage(response: Response): Promise<string> {
  const text = errorDetailOf(await response.json().catch(() => null));
  return `${response.status}${text ? ` ${text.slice(0, 300)}` : ` ${response.statusText}`}`.trim();
}
