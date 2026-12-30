/**
 * Trello REST API client
 *
 * API docs:
 * - Cards: https://developer.atlassian.com/cloud/trello/rest/api-group-cards/
 *   - Create card: POST /1/cards (idList required)
 *   - Get card: GET /1/cards/{id}
 * - Boards: https://developer.atlassian.com/cloud/trello/rest/api-group-boards/
 *   - Get member boards: GET /1/members/me/boards
 * - Lists: https://developer.atlassian.com/cloud/trello/rest/api-group-lists/
 *   - Get board lists: GET /1/boards/{id}/lists
 * - Checklists: https://developer.atlassian.com/cloud/trello/rest/api-group-checklists/
 *   - Create checklist: POST /1/checklists
 *   - Create checkItem: POST /1/checklists/{id}/checkItems
 * - Attachments: https://developer.atlassian.com/cloud/trello/rest/api-group-cards/#api-cards-id-attachments-post
 *   - Create attachment: POST /1/cards/{id}/attachments
 */

import { AttachmentBudget, fetchWithSignal } from "./attachment-download.ts";
import { attachmentHttpError } from "./attachment-failure.ts";
import { fetchWithPinnedAuth } from "./fetch-with-pinned-auth.ts";
import type { PullRequestLink } from "./pull-request-link.ts";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { fetchWithRetry } from "@devintern/utils";
import { mimeTypeFromFilename } from "./mime.ts";
import { ensureTrelloWebhook } from "./trello-webhooks.ts";
import type { WebhookSync } from "./webhook-sync.ts";

export interface TrelloBoard {
  id: string;
  name: string;
  shortUrl: string;
}

export interface TrelloList {
  id: string;
  name: string;
}

export interface TrelloCard {
  id: string;
  shortLink: string;
  url: string;
  name: string;
}

export interface TrelloLabel {
  id: string;
  name: string;
  color: string;
}

export interface TrelloCardDetail extends TrelloCard {
  desc: string;
  idList: string;
  idBoard: string;
  board?: {
    id: string;
    shortLink?: string;
  };
  labels: TrelloLabel[];
  idMembers: string[];
  dateLastActivity: string;
  shortUrl: string;
}

/** Where a card sits: archived or not, and the name of its list. */
export interface TrelloCardStatus {
  id: string;
  shortLink: string;
  /** Archived. */
  closed: boolean;
  /** Name of the card's list, when Trello returned it. */
  listName?: string;
}

export interface TrelloAction {
  id: string;
  type: string;
  date: string;
  memberCreator: {
    id: string;
    username: string;
    fullName: string;
  };
  data: {
    text?: string;
  };
}

export interface TrelloAttachment {
  id: string;
  name: string;
  url: string;
  mimeType: string;
  bytes: number;
  date: string;
  /** Whether a file was uploaded, as opposed to a link that was attached. */
  isUpload?: boolean;
  /** Original name of an uploaded file; `name` can be edited on the card. */
  fileName?: string;
}

export interface TrelloCheckItem {
  id: string;
  name: string;
}

/**
 * Normalize a Trello card reference to an ID or short link for API calls.
 *
 * Accepts short links (e.g. `4uWKPOTv`), 24-character card IDs, or full card URLs
 * (e.g. `https://trello.com/c/4uWKPOTv/card-slug`).
 */
export function parseTrelloCardReference(input: string): string {
  const trimmed = input.trim();
  const urlMatch = trimmed.match(/(?:https?:\/\/)?(?:[\w-]+\.)?trello\.com\/c\/([a-zA-Z0-9]+)/i);
  if (urlMatch?.[1]) {
    return urlMatch[1];
  }
  return trimmed;
}

/** Trello serves the same download path on both hosts and reports either one. */
const DOWNLOAD_ORIGINS = new Set(["https://trello.com", "https://api.trello.com"]);

/** Whether a URL is Trello's download endpoint for a file uploaded to a card. */
function isTrelloDownloadUrl({ origin, pathname }: URL): boolean {
  return (
    DOWNLOAD_ORIGINS.has(origin) &&
    /^\/1\/cards\/[^/]+\/attachments\/[^/]+\/download\/[^/]+$/.test(pathname)
  );
}

export class TrelloClient {
  private apiKey: string;
  private apiToken: string;
  private baseUrl = "https://api.trello.com/1";
  /** Short board id -> long id lookups (promises, so concurrent callers share one request). */
  private boardIdCache = new Map<string, Promise<string>>();

  /**
   * Create a Trello REST API client.
   *
   * @param config - Power-Up API key and user token. `baseUrl` and
   *   `TRELLO_API_BASE_URL` are for tests/proxies; production uses Trello's API.
   */
  constructor(config: { apiKey: string; apiToken: string; baseUrl?: string }) {
    this.apiKey = config.apiKey;
    this.apiToken = config.apiToken;
    this.baseUrl = config.baseUrl ?? process.env.TRELLO_API_BASE_URL ?? "https://api.trello.com/1";
  }

  /**
   * Build a fully qualified Trello API URL with auth query parameters.
   *
   * @param endpoint - API path (e.g. `/cards`).
   * @param params - Additional query parameters.
   * @returns Absolute request URL including key and token.
   */
  private buildUrl(endpoint: string, params?: Record<string, string>): string {
    const url = new URL(`${this.baseUrl}${endpoint}`);
    url.searchParams.set("key", this.apiKey);
    url.searchParams.set("token", this.apiToken);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        url.searchParams.set(key, value);
      }
    }
    return url.toString();
  }

  /**
   * Send an authenticated request to the Trello REST API.
   *
   * @param endpoint - API path.
   * @param method - HTTP method (default `GET`).
   * @param body - Optional form-urlencoded body for non-GET requests.
   * @returns Parsed JSON response body.
   * @throws When the response status is not OK.
   */
  private async request<T>(
    endpoint: string,
    method: string = "GET",
    body?: Record<string, string>,
  ): Promise<T> {
    const url = this.buildUrl(endpoint);
    const options: RequestInit = { method };

    if (body && method !== "GET") {
      const formData = new URLSearchParams();
      for (const [key, value] of Object.entries(body)) {
        formData.append(key, value);
      }
      options.body = formData.toString();
      options.headers = { "Content-Type": "application/x-www-form-urlencoded" };
    }

    // fetchWithRetry absorbs transient network errors ("Unable to connect",
    // DNS/connect failures) and retryable HTTP statuses (DEVINTERN-8).
    const response = await fetchWithRetry(url, options);

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Trello API error (${response.status}): ${errorText}`);
    }

    return response.json() as T;
  }

  /**
   * Make sure a model's (typically a board's) events are delivered to a URL.
   *
   * Trello probes the callback URL with HEAD when a webhook is created; the
   * target must answer 200 for it to be accepted.
   *
   * @param callbackUrl - Webhook target URL (e.g. a relay ingest URL).
   * @param idModel - Full (24-character) id of the board or other model.
   * @throws When a Trello API request or the callback probe fails.
   */
  async ensureWebhook(callbackUrl: string, idModel: string): Promise<WebhookSync> {
    return ensureTrelloWebhook(this.request.bind(this), this.apiToken, callbackUrl, idModel);
  }

  private normalizeCardId(cardIdOrShortLink: string): string {
    return parseTrelloCardReference(cardIdOrShortLink);
  }

  /**
   * List boards for the authenticated member.
   *
   * @returns Board id, name, and short URL records.
   * @throws When the Trello API request fails.
   */
  async getBoards(): Promise<TrelloBoard[]> {
    return this.request<TrelloBoard[]>("/members/me/boards");
  }

  /**
   * Resolve a board id or short id (the 8 characters in the board URL) to the
   * 24-character id. Endpoints such as `/search` and webhook `idModel` reject
   * short ids. Results are cached per client.
   *
   * @param boardId - Long board id or short id.
   * @returns The 24-character board id.
   * @throws When the board cannot be found or the API request fails.
   */
  async resolveBoardId(boardId: string): Promise<string> {
    if (/^[0-9a-f]{24}$/i.test(boardId)) return boardId;
    let pending = this.boardIdCache.get(boardId);
    if (!pending) {
      pending = this.request<{ id: string }>(
        `/boards/${encodeURIComponent(boardId)}?fields=id`,
      ).then((board) => board.id);
      this.boardIdCache.set(boardId, pending);
      pending.catch(() => this.boardIdCache.delete(boardId));
    }
    return pending;
  }

  /**
   * List lists on a board.
   *
   * @param boardId - Trello board ID.
   * @returns List id and name records.
   * @throws When the Trello API request fails.
   */
  async getLists(boardId: string): Promise<TrelloList[]> {
    return this.request<TrelloList[]>(`/boards/${boardId}/lists`);
  }

  /**
   * Fetch a card by ID or short link.
   *
   * @param cardIdOrShortLink - Card ID or short link token.
   * @returns Card metadata including URL.
   * @throws When the card is not found or the API request fails.
   */
  async getCard(cardIdOrShortLink: string): Promise<TrelloCard> {
    const cardId = this.normalizeCardId(cardIdOrShortLink);
    return this.request<TrelloCard>(`/cards/${cardId}`);
  }

  /**
   * Create a card on a list.
   *
   * @param name - Card title.
   * @param description - Card description.
   * @param listId - Target list ID.
   * @returns Created card metadata.
   * @throws When the Trello API request fails.
   */
  async createCard(name: string, description: string, listId: string): Promise<TrelloCard> {
    return this.request<TrelloCard>("/cards", "POST", {
      idList: listId,
      name,
      desc: description,
    });
  }

  /**
   * List labels defined on a board.
   *
   * @param boardId - Trello board ID.
   * @returns Board labels (name may be empty for color-only labels).
   * @throws When the Trello API request fails.
   */
  async getBoardLabels(boardId: string): Promise<TrelloLabel[]> {
    return this.request<TrelloLabel[]>(`/boards/${boardId}/labels`);
  }

  /**
   * Replace a card's labels with the given label ids.
   *
   * @param cardIdOrShortLink - Card ID or short link.
   * @param labelIds - Board label IDs to apply (empty clears labels).
   * @throws When the Trello API request fails.
   */
  async setCardLabels(cardIdOrShortLink: string, labelIds: string[]): Promise<void> {
    const cardId = this.normalizeCardId(cardIdOrShortLink);
    await this.request(`/cards/${cardId}`, "PUT", {
      idLabels: labelIds.join(","),
    });
  }

  /**
   * Add a checklist item to a card, creating a "Subtasks" checklist if needed.
   *
   * @param parentCardId - Parent card ID.
   * @param name - Checklist item title.
   * @param description - Optional description appended to the item name.
   * @returns Created check item id and name.
   * @throws When the Trello API request fails.
   */
  async createChecklistItem(
    parentCardId: string,
    name: string,
    description?: string,
  ): Promise<TrelloCheckItem> {
    const cardId = this.normalizeCardId(parentCardId);
    // Ensure the card has a checklist
    const checklists = await this.request<Array<{ id: string }>>(`/cards/${cardId}/checklists`);

    let checklistId: string;
    if (checklists.length === 0) {
      const newChecklist = await this.request<{ id: string }>("/checklists", "POST", {
        idCard: cardId,
        name: "Subtasks",
      });
      checklistId = newChecklist.id;
    } else {
      checklistId = checklists[0]!.id;
    }

    // Add check item
    const itemName = description ? `${name}: ${description}` : name;
    const checkItem = await this.request<TrelloCheckItem>(
      `/checklists/${checklistId}/checkItems`,
      "POST",
      { name: itemName },
    );

    return checkItem;
  }

  /**
   * Attach an external URL to a card.
   *
   * @param cardId - Target card ID.
   * @param url - URL to attach.
   * @param name - Optional attachment display name (default `Linked issue`).
   * @throws When the Trello API request fails.
   */
  async addAttachment(cardId: string, url: string, name?: string): Promise<void> {
    const normalizedCardId = this.normalizeCardId(cardId);
    await this.request(`/cards/${normalizedCardId}/attachments`, "POST", {
      url,
      name: name || "Linked issue",
    });
  }

  /**
   * Attach a pull request URL to a card, once per URL.
   *
   * @throws When the Trello API request fails.
   */
  async linkPullRequest(cardId: string, link: PullRequestLink): Promise<void> {
    const attachments = await this.getCardAttachments(cardId);
    if (attachments.some((attachment) => attachment.url === link.url)) return;
    // Trello caps attachment names at 256 characters.
    await this.addAttachment(cardId, link.url, link.title.slice(0, 256));
  }

  /**
   * Upload a local file as a card attachment (multipart).
   *
   * @param cardIdOrShortLink - Card ID or short link token.
   * @param filePath - Absolute path to the local file.
   * @param options - Optional filename / MIME overrides.
   * @throws When the Trello API request fails.
   */
  async uploadAttachment(
    cardIdOrShortLink: string,
    filePath: string,
    options?: { filename?: string; mimeType?: string },
  ): Promise<void> {
    const cardId = this.normalizeCardId(cardIdOrShortLink);
    const filename = options?.filename || basename(filePath);
    const mimeType = options?.mimeType || mimeTypeFromFilename(filename);
    const bytes = new Uint8Array(readFileSync(filePath));
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: mimeType }), filename);
    form.append("name", filename);

    const response = await fetchWithRetry(this.buildUrl(`/cards/${cardId}/attachments`), {
      method: "POST",
      body: form,
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Trello attachment upload failed (${response.status}): ${errorText}`);
    }
  }

  /**
   * Fetch full card details including description, list, board, and labels.
   *
   * @param cardIdOrShortLink - Card ID or short link token.
   * @returns Detailed card metadata.
   * @throws When the card is not found or the API request fails.
   */
  async getCardWithDetails(cardIdOrShortLink: string): Promise<TrelloCardDetail> {
    const cardId = this.normalizeCardId(cardIdOrShortLink);
    return this.request<TrelloCardDetail>(`/cards/${cardId}`, "GET", {
      fields:
        "id,name,desc,shortLink,url,shortUrl,idList,idBoard,labels,idMembers,dateLastActivity",
      board: "true",
      board_fields: "id,shortLink",
    } as Record<string, string>);
  }

  /**
   * Fetch a card's archived flag and list name.
   *
   * @param cardIdOrShortLink - Card ID, short link, or card URL.
   * @returns Card status, or `null` when the card does not exist (Trello
   *   answers 404, or 400 `invalid id` for a malformed one).
   * @throws When the Trello API request fails for another reason.
   */
  async getCardStatus(cardIdOrShortLink: string): Promise<TrelloCardStatus | null> {
    const cardId = encodeURIComponent(this.normalizeCardId(cardIdOrShortLink));
    let card: {
      id: string;
      shortLink: string;
      closed?: boolean;
      list?: { name?: string } | null;
    };
    try {
      card = await this.request(
        `/cards/${cardId}?fields=id,shortLink,closed&list=true&list_fields=name`,
      );
    } catch (error) {
      if (error instanceof Error && /^Trello API error \((?:400|404)\)/.test(error.message)) {
        return null;
      }
      throw error;
    }
    return {
      id: card.id,
      shortLink: card.shortLink,
      closed: card.closed === true,
      ...(card.list?.name ? { listName: card.list.name } : {}),
    };
  }

  /**
   * Fetch comments (commentCard actions) on a card.
   *
   * @param cardId - Card ID or short link.
   * @returns Array of comment actions, newest first.
   * @throws When the Trello API request fails.
   */
  async getCardComments(cardId: string): Promise<TrelloAction[]> {
    const normalizedCardId = this.normalizeCardId(cardId);
    return this.request<TrelloAction[]>(`/cards/${normalizedCardId}/actions`, "GET", {
      filter: "commentCard",
    } as Record<string, string>);
  }

  /**
   * Post a text comment on a card.
   *
   * @param cardId - Card ID or short link.
   * @param text - Comment body (plain text).
   * @throws When the Trello API request fails.
   */
  async postCardComment(cardId: string, text: string): Promise<void> {
    const normalizedCardId = this.normalizeCardId(cardId);
    await this.request(`/cards/${normalizedCardId}/actions/comments`, "POST", { text });
  }

  /**
   * Move a card to a different list.
   *
   * @param cardId - Card ID or short link.
   * @param listId - Target list ID.
   * @throws When the Trello API request fails.
   */
  async moveCardToList(cardId: string, listId: string): Promise<void> {
    const normalizedCardId = this.normalizeCardId(cardId);
    await this.request(`/cards/${normalizedCardId}`, "PUT", { idList: listId });
  }

  /**
   * Fetch file/URL attachments on a card.
   *
   * @param cardId - Card ID or short link.
   * @returns Array of attachment metadata.
   * @throws When the Trello API request fails.
   */
  async getCardAttachments(cardId: string): Promise<TrelloAttachment[]> {
    const normalizedCardId = this.normalizeCardId(cardId);
    return this.request<TrelloAttachment[]>(`/cards/${normalizedCardId}/attachments`);
  }

  /**
   * Download a file uploaded to a card. Trello's download endpoint answers 401
   * to the `key`/`token` query parameters the rest of the API takes: it reads
   * the credential only from an `Authorization` header, which is sent nowhere
   * else, including the storage host a download may redirect to.
   *
   * @param url - `url` of an uploaded attachment.
   * @param budget - Limits shared by the downloads of a run.
   * @throws When the download fails.
   */
  async downloadAttachment(
    url: string,
    budget: AttachmentBudget = new AttachmentBudget(),
  ): Promise<ArrayBuffer> {
    return budget.download(async (signal) => {
      const response = await fetchWithPinnedAuth(
        url,
        {
          Authorization: `OAuth oauth_consumer_key="${this.apiKey}", oauth_token="${this.apiToken}"`,
        },
        isTrelloDownloadUrl,
        fetchWithSignal(signal),
      );
      if (!response.ok) throw attachmentHttpError(response);
      return response;
    });
  }

  /**
   * Search cards using Trello search operators.
   *
   * Query syntax: free text plus operators like `list:"To Do"`, `label:bug`,
   * `is:open`, `due:week`. See
   * https://support.atlassian.com/trello/docs/searching-for-cards-all-boards/
   *
   * @param query - Trello search query.
   * @param boardId - Optional board ID to scope the search to.
   * @returns Matching cards (first 100) and total count of returned cards.
   * @throws When the Trello API request fails. Transient network errors and
   *   retryable HTTP statuses are retried with backoff via `fetchWithRetry`.
   */
  /**
   * List recent actions on a board (newest first).
   *
   * Purpose-built for polling: pass the last seen action id as `since` to
   * receive only newer actions. An empty result means nothing changed.
   *
   * @param boardId - Trello board ID.
   * @param options - `since`: action id or ISO date lower bound; `limit`: page size (default 50).
   * @returns Actions newer than `since`, newest first.
   * @throws When the Trello API request fails.
   */
  async getBoardActions(
    boardId: string,
    options: { since?: string; limit?: number } = {},
  ): Promise<TrelloAction[]> {
    const params: Record<string, string> = { limit: String(options.limit ?? 50) };
    if (options.since) {
      params.since = options.since;
    }

    const url = this.buildUrl(`/boards/${boardId}/actions`, params);
    const response = await fetchWithRetry(url);

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Trello API error (${response.status}): ${errorText}`);
    }

    return (await response.json()) as TrelloAction[];
  }

  async searchCards(
    query: string,
    boardId?: string,
  ): Promise<{ cards: TrelloCard[]; total: number }> {
    const longBoardId = boardId ? await this.resolveBoardId(boardId) : undefined;
    const params: Record<string, string> = {
      query,
      modelTypes: "cards",
      cards_limit: "100",
      card_fields: "id,shortLink,url,name",
    };
    if (longBoardId) {
      params.idBoards = longBoardId;
    }

    const url = this.buildUrl("/search", params);
    const response = await fetchWithRetry(url);

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Trello API error (${response.status}): ${errorText}`);
    }

    const data = (await response.json()) as { cards?: TrelloCard[] };
    const cards = data.cards || [];
    return { cards, total: cards.length };
  }
}
