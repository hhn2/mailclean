export type Verdict = "marketing" | "keep" | "unsure";
export type Decision = "marketing" | "keep";

export interface MessageMeta {
  id: string;
  threadId: string;
  fromName: string;
  fromAddr: string; // lower-cased
  subject: string;
  date: number; // epoch ms
  unread: boolean;
  labels: string[];
  listUnsubscribe: string | null;
  listUnsubscribePost: string | null;
}

export interface RuleResult {
  verdict: Verdict;
  reason: string;
}

export interface StoredMessage extends MessageMeta {
  rule: RuleResult;
  modelVerdict: Decision | null;
  override: Decision | null;
}
