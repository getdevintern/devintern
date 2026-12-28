/** Task attachments of the in-process Asana fake (`fake-asana.ts`). */

import { projectTaskPayload } from "./fake-asana-fields";

export interface FakeAsanaAttachment {
  gid: string;
  name: string;
  /** Called on every read, because Asana signs a new short-lived URL each time. */
  download_url: () => string | null;
  permanent_url: string;
  /** `asana` for an upload, `external` for a link, or another hosting service. */
  resource_subtype: string;
}

/** Records of `GET /attachments?parent=…`, honoring `opt_fields`. */
export function attachmentRecords(
  attachments: readonly FakeAsanaAttachment[],
  optFields: string[] | undefined,
): Array<Record<string, unknown>> {
  return attachments.map((attachment) =>
    projectTaskPayload({ ...attachment, download_url: attachment.download_url() }, optFields),
  );
}
