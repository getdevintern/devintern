/** HTTP helpers for the in-process Trello fake (`fake-trello.ts`). */

export function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** Parse a form-encoded request body; an unreadable body is an empty form. */
export async function readForm(request: Request): Promise<Record<string, string>> {
  try {
    const params = new URLSearchParams(await request.text());
    const form: Record<string, string> = {};
    for (const [key, value] of params) form[key] = value;
    return form;
  } catch {
    return {};
  }
}
