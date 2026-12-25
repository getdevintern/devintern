/**
 * Loopback GitLab for `devintern worker connect gitlab`: the version, project
 * access, and project hooks routes of REST v4 for one project, which starts
 * with a hook the user made.
 *
 * Shapes follow GitLab's public "Project webhooks" API docs. The fake cannot
 * detect drift in the real API, and a hook test only answers: it delivers
 * nothing to the hook's URL.
 */

const PROJECT_ID = 4242;
const MAINTAINER = 40;
/** The scripted hook-test failure: GitLab has no note to build the event from. */
export const NO_NOTES_MESSAGE = "Ensure the project has notes.";

interface Hook {
  id: number;
  url: string;
  name: string;
  [setting: string]: unknown;
}

/** A hook's write-only values; responses only say whether they are set. */
interface HookCredentials {
  token?: string;
  signing_token?: string;
}

/** One accepted hook create, update, or delete, without credential values. */
export interface FakeGitLabHookWrite {
  method: string;
  hookId: number;
  settings?: Record<string, unknown>;
}

export interface FakeGitLabHooksOptions {
  /** Answer of `GET /version`; signing tokens exist from 19.0. */
  version: string;
  projectPath: string;
  /** Project access level by accepted `PRIVATE-TOKEN`. */
  tokens: Record<string, number>;
  /** Called with `METHOD /path` for every request, in arrival order. */
  onRequest: (request: string) => void;
}

export class FakeGitLabHooks {
  readonly url: string;
  readonly projectId = PROJECT_ID;
  readonly hookWrites: FakeGitLabHookWrite[] = [];
  /** Requests to unknown routes, or with a token the fake does not accept. */
  readonly unexpectedRequests: string[] = [];
  /** Set to refuse hook tests with {@link NO_NOTES_MESSAGE}. */
  failHookTests = false;

  private readonly server: ReturnType<typeof Bun.serve>;
  private readonly credentials = new Map<number, HookCredentials>();
  private readonly hooks = new Map<number, Hook>();
  private nextHookId = 502;

  constructor(private readonly options: FakeGitLabHooksOptions) {
    this.hooks.set(501, {
      id: 501,
      url: "https://ci.example.invalid/gitlab",
      name: "User CI",
      push_events: true,
      note_events: false,
    });
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => this.handle(request),
    });
    this.url = `http://127.0.0.1:${this.server.port}`;
  }

  /** Every hook in the project, oldest first. */
  listHooks(): Hook[] {
    return structuredClone([...this.hooks.values()]);
  }

  /** Whether the hook holds exactly these credentials, without exposing them. */
  hasCredentials(hookId: number, expected: HookCredentials): boolean {
    const held = this.credentials.get(hookId);
    return held?.token === expected.token && held?.signing_token === expected.signing_token;
  }

  /** Delete a hook the way a user would in GitLab's settings. */
  removeHook(hookId: number): void {
    this.hooks.delete(hookId);
  }

  stop(): void {
    this.server.stop(true);
  }

  private async handle(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname.replace(/^\/api\/v4(?=\/)/, "");
    const route = `${request.method} ${path}`;
    this.options.onRequest(route);
    const access = this.options.tokens[request.headers.get("private-token") ?? ""];
    if (access === undefined) {
      this.unexpectedRequests.push(`${route} (401)`);
      return message(401, "401 Unauthorized");
    }
    if (route === "GET /version") {
      return Response.json({ version: this.options.version, revision: "e2e" });
    }
    if (route === `GET /projects/${encodeURIComponent(this.options.projectPath)}`) {
      return Response.json({
        id: PROJECT_ID,
        path_with_namespace: this.options.projectPath,
        permissions: { project_access: { access_level: access }, group_access: null },
      });
    }
    const hookRoute = /^\/projects\/4242\/hooks(?:\/(\d+)(\/test\/note_events)?)?$/.exec(path);
    if (hookRoute) {
      if (access < MAINTAINER) return message(403, "403 Forbidden");
      const response = await this.handleHook(request, hookRoute[1], Boolean(hookRoute[2]));
      if (response) return response;
    }
    this.unexpectedRequests.push(route);
    return message(404, "404 Not Found");
  }

  private async handleHook(
    request: Request,
    idText: string | undefined,
    isTest: boolean,
  ): Promise<Response | undefined> {
    const { method } = request;
    if (idText === undefined) {
      return method === "POST" ? this.write(request, this.nextHookId++) : undefined;
    }
    const id = Number(idText);
    const hook = this.hooks.get(id);
    if (!hook) return message(404, "404 Not found");
    if (isTest) {
      if (method !== "POST") return undefined;
      return this.failHookTests ? message(422, NO_NOTES_MESSAGE) : message(201, "201 Created");
    }
    if (method === "GET") return this.hookResponse(hook, 200);
    if (method === "PUT") return this.write(request, id);
    if (method !== "DELETE") return undefined;
    this.hooks.delete(id);
    this.hookWrites.push({ method, hookId: id });
    return new Response(null, { status: 204 });
  }

  /** Create or update a hook. GitLab before 19 ignores the unknown `signing_token`. */
  private async write(request: Request, id: number): Promise<Response> {
    const body = (await request.json()) as Record<string, unknown> & HookCredentials;
    const { token, signing_token: signingToken, ...settings } = body;
    const signs = Number.parseInt(this.options.version, 10) >= 19 && signingToken !== undefined;
    if (signs && !/^whsec_[A-Za-z0-9+/]{43}=$/.test(signingToken)) {
      return message(400, "signing_token is invalid");
    }
    this.credentials.set(id, {
      ...this.credentials.get(id),
      ...(token === undefined ? {} : { token }),
      ...(signs ? { signing_token: signingToken } : {}),
    });
    const hook = { ...this.hooks.get(id), ...settings, id } as Hook;
    this.hooks.set(id, hook);
    this.hookWrites.push({ method: request.method, hookId: id, settings });
    return this.hookResponse(hook, request.method === "POST" ? 201 : 200);
  }

  private hookResponse(hook: Hook, status: number): Response {
    const held = this.credentials.get(hook.id);
    return Response.json(
      {
        ...hook,
        project_id: PROJECT_ID,
        token_present: held?.token !== undefined,
        signing_token_present: held?.signing_token !== undefined,
      },
      { status },
    );
  }
}

function message(status: number, text: string): Response {
  return Response.json({ message: text }, { status });
}
