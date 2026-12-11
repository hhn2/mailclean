import type { MessageMeta } from "../core/types.ts";

export class NeedsSignInError extends Error {}

export interface MailProvider {
  currentHistoryId(): Promise<string>;
  listInboxIds(pageToken?: string): Promise<{ ids: string[]; nextPageToken?: string }>;
  getMeta(ids: string[]): Promise<MessageMeta[]>;
  changesSince(
    historyId: string,
  ): Promise<{ added: string[]; removed: string[]; historyId: string } | "expired">;
  trash(ids: string[]): Promise<void>;
  untrash(ids: string[]): Promise<void>;
}
