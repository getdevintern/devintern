/**
 * GitLab project uploads and MR notes for artifact-publication tests, plugged
 * into `FakeGitlabForge.artifacts`.
 *
 * - `POST /projects/:id/uploads` parses the multipart body and keeps the file
 *   name, media type, and bytes; `refuseUploads` answers a status instead.
 * - `GET /merge_requests/:iid/notes` serves the notes sorted and paginated.
 * - `POST` adds a note as the token's user. `PUT /notes/:id` edits one, and
 *   answers 403 for another author's note, as GitLab does for a non-maintainer.
 *
 * Shapes follow the product's response schemas and GitLab's public API docs
 * (project markdown uploads, notes). A fake cannot detect provider drift.
 */

/** Project settings that decide who can open an uploaded file. */
interface FakeGitlabMediaAccess {
  visibility: "public" | "internal" | "private";
  /** "Require authentication to view media files". */
  enforce_auth_checks_on_uploads: boolean;
}

/** One multipart upload request, accepted or refused. */
interface FakeGitlabUpload {
  /** Request `Content-Type` without its boundary. */
  contentType: string;
  /** Form field names, in order. */
  fields: string[];
  name: string;
  mediaType: string;
  bytes: Uint8Array;
  /** Served `full_path`; undefined when the upload was refused. */
  fullPath?: string;
}

/** One MR note the fake holds. */
interface FakeGitlabNote {
  id: number;
  mergeRequestIid: number;
  authorId: number;
  body: string;
  /** ISO time; the list route sorts by it. */
  createdAt: string;
}

/** What the forge knows that these routes need. */
interface ForgeContext {
  /** Id of the token's user, which `GET /user` reports. */
  userId: number;
  holdsMergeRequest: (iid: number) => boolean;
}

const REFUSALS = {
  403: "403 Forbidden",
  413: "413 Request Entity Too Large",
} as const;

export class FakeGitlabArtifacts {
  /** Every upload request, in order. */
  readonly uploads: FakeGitlabUpload[] = [];
  readonly notes: FakeGitlabNote[] = [];
  /** Note writes the API received, in order, including refused ones. */
  readonly noteWrites: Array<{ method: "POST" | "PUT"; id: number }> = [];
  /** Answer uploads with this status from now on. */
  refuseUploads?: keyof typeof REFUSALS;
  /**
   * Store the next `POST notes` but never answer it, so a test can stop the run
   * right after its note landed. Resets itself.
   */
  holdNextNote = false;

  constructor(public media: FakeGitlabMediaAccess) {}

  /** Add a note another person wrote, outside the API. */
  addNote(note: Omit<FakeGitlabNote, "id">): FakeGitlabNote {
    const added = { ...note, id: 501 + this.notes.length };
    this.notes.push(added);
    return added;
  }

  /** Answer an upload or note request; `null` leaves it to the forge's other routes. */
  async serve(request: Request, rest: string, forge: ForgeContext): Promise<Response | null> {
    if (rest === "/uploads" && request.method === "POST") return this.upload(request);
    const route = rest.match(/^\/merge_requests\/(\d+)\/notes(?:\/(\d+))?$/);
    const iid = Number(route?.[1]);
    if (!route || !forge.holdsMergeRequest(iid)) return null;
    if (!route[2] && request.method === "GET") {
      return this.list(iid, new URL(request.url).searchParams);
    }
    if (!route[2] && request.method === "POST") {
      const note = this.addNote({
        mergeRequestIid: iid,
        authorId: forge.userId,
        body: await noteBody(request),
        createdAt: new Date().toISOString(),
      });
      this.noteWrites.push({ method: "POST", id: note.id });
      if (this.holdNextNote) {
        this.holdNextNote = false;
        await new Promise<void>((resolve) => {
          request.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return Response.json(served(note), { status: 201 });
    }
    if (route[2] && request.method === "PUT") {
      const id = Number(route[2]);
      this.noteWrites.push({ method: "PUT", id });
      const note = this.notes.find((entry) => entry.id === id && entry.mergeRequestIid === iid);
      if (!note) return Response.json({ message: "404 Note Not Found" }, { status: 404 });
      if (note.authorId !== forge.userId) {
        return Response.json({ message: "403 Forbidden" }, { status: 403 });
      }
      note.body = await noteBody(request);
      return Response.json(served(note));
    }
    return null;
  }

  private async upload(request: Request): Promise<Response> {
    const contentType = (request.headers.get("content-type") ?? "").split(";")[0]!.trim();
    const form = await request.formData().catch(() => undefined);
    const file = form?.get("file");
    if (!form || !(file instanceof File)) {
      this.uploads.push({
        contentType,
        fields: form ? [...form.keys()] : [],
        name: "",
        mediaType: "",
        bytes: new Uint8Array(),
      });
      return Response.json({ error: "file is missing" }, { status: 400 });
    }
    const upload: FakeGitlabUpload = {
      contentType,
      fields: [...form.keys()],
      name: file.name,
      mediaType: file.type,
      bytes: new Uint8Array(await file.arrayBuffer()),
    };
    this.uploads.push(upload);
    if (this.refuseUploads) {
      const status = this.refuseUploads;
      return Response.json({ message: REFUSALS[status] }, { status });
    }
    const path = `/uploads/${crypto.randomUUID().replaceAll("-", "")}/${file.name}`;
    upload.fullPath = `/-/project/1${path}`;
    return Response.json(
      {
        id: this.uploads.length,
        alt: file.name,
        url: path,
        full_path: upload.fullPath,
        markdown: `![${file.name}](${path})`,
      },
      { status: 201 },
    );
  }

  private list(iid: number, query: URLSearchParams): Response {
    // GitLab sorts notes by creation time, newest first unless asked otherwise.
    const direction = query.get("sort") === "asc" ? 1 : -1;
    const perPage = Number(query.get("per_page") ?? 20);
    const start = (Number(query.get("page") ?? 1) - 1) * perPage;
    return Response.json(
      this.notes
        .filter((note) => note.mergeRequestIid === iid)
        .sort((a, b) => direction * a.createdAt.localeCompare(b.createdAt))
        .slice(start, start + perPage)
        .map(served),
    );
  }
}

function served(note: FakeGitlabNote): unknown {
  return {
    id: note.id,
    body: note.body,
    author: { id: note.authorId, username: `user-${note.authorId}`, state: "active" },
    created_at: note.createdAt,
    system: false,
  };
}

async function noteBody(request: Request): Promise<string> {
  const parsed = (await request.json()) as { body?: unknown };
  if (typeof parsed.body !== "string") throw new Error("note body is missing");
  return parsed.body;
}
