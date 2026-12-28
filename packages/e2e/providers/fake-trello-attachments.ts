/** Card attachments of the in-process Trello fake (`fake-trello.ts`). */

export interface FakeTrelloAttachment {
  id: string;
  cardId: string;
  name: string;
  url: string;
  mimeType: string;
  bytes: number;
  date: string;
  /** Uploaded file (`true`) or attached link (`false`). */
  isUpload: boolean;
  /** Original name of an upload; Trello omits it for links. */
  fileName?: string;
}

/** Attachment record of a file uploaded to a card. */
export function uploadedFile(
  cardId: string,
  url: string,
  name: string,
  fileName?: string,
): FakeTrelloAttachment {
  return {
    id: crypto.randomUUID().replace(/-/g, "").slice(0, 24),
    cardId,
    name,
    url,
    mimeType: "text/plain",
    bytes: 9,
    date: "2026-01-01T00:00:00.000Z",
    isUpload: true,
    ...(fileName ? { fileName } : {}),
  };
}
