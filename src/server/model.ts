import type { Decision } from "../core/types.ts";
import type { Store } from "./store.ts";

const BATCH = 25;

const SYSTEM_PROMPT = [
  "You are sorting a person's email. For each item you are given a sender and a subject.",
  'Answer "marketing" for promotional or newsletter mail they didn\'t need.',
  'Answer "keep" for receipts, orders, shipping, accounts, security, school, and personal mail.',
  'When unsure, answer "keep".',
  'Reply with JSON only: {"results":[{"id":"<id>","verdict":"marketing"|"keep"}]} with one entry per item.',
].join(" ");

const FORMAT = {
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, verdict: { type: "string", enum: ["marketing", "keep"] } },
        required: ["id", "verdict"],
      },
    },
  },
  required: ["results"],
};

export class OllamaClassifier {
  private model: string;
  private baseUrl: string;
  private fetchImpl: typeof fetch;
  private timeoutMs: number;

  constructor(model: string, baseUrl = "http://127.0.0.1:11434", fetchImpl: typeof fetch = fetch, timeoutMs = 120_000) {
    this.model = model;
    this.baseUrl = baseUrl;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  /** True when Ollama answers and the model is pulled. Never throws. */
  async available(): Promise<boolean> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return false;
      const body = (await res.json()) as { models?: { name?: unknown }[] };
      if (!Array.isArray(body.models)) return false;
      const wanted = this.model.includes(":") ? this.model : `${this.model}:latest`;
      return body.models.some((m) => m.name === this.model || m.name === wanted);
    } catch {
      return false;
    }
  }

  /**
   * Sends only sender and subject, keyed by an opaque per-batch index. Returns verdicts for
   * the items the model answered validly; never throws.
   */
  async classify(items: { id: string; from: string; subject: string }[]): Promise<Map<string, Decision>> {
    const out = new Map<string, Decision>();
    const conflicted = new Set<string>();
    const byIndex = new Map<string, string>();
    const shown = items.map((it, i) => {
      byIndex.set(String(i), it.id);
      return { id: String(i), from: it.from, subject: it.subject };
    });
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
        body: JSON.stringify({
          model: this.model,
          stream: false,
          format: FORMAT,
          options: { temperature: 0 },
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: JSON.stringify(shown) },
          ],
        }),
      });
      if (!res.ok) return out;
      const body = (await res.json()) as { message?: { content?: unknown } };
      const content = body.message?.content;
      if (typeof content !== "string") return out;
      const parsed = JSON.parse(content) as { results?: unknown };
      if (!Array.isArray(parsed.results)) return out;
      for (const r of parsed.results) {
        if (!r || typeof r !== "object") continue;
        const { id, verdict } = r as { id?: unknown; verdict?: unknown };
        if (typeof id !== "string" || (verdict !== "marketing" && verdict !== "keep")) continue;
        const realId = byIndex.get(id);
        if (realId === undefined) continue;
        const prev = out.get(realId);
        if (prev !== undefined && prev !== verdict) conflicted.add(realId);
        out.set(realId, verdict);
      }
      // conflicting answers for one item are dropped: marketing needs an unambiguous verdict
      for (const id of conflicted) out.delete(id);
    } catch {
      return new Map();
    }
    return out;
  }
}

export interface ModelStatus {
  state: "off" | "running" | "idle";
  remaining: number;
}

const ALL = Number.MAX_SAFE_INTEGER;

/**
 * Runs unsure messages through the local model in batches of 25 until none are pending or a
 * batch makes no progress. Single-flight; run() never rejects because of Ollama failures.
 */
export class ModelPass {
  private store: Store;
  private clf: OllamaClassifier;
  private current: Promise<void> | null = null;
  private state: ModelStatus["state"] = "idle";

  constructor(store: Store, clf: OllamaClassifier) {
    this.store = store;
    this.clf = clf;
  }

  status(): ModelStatus {
    return { state: this.state, remaining: this.store.pendingModel(ALL).length };
  }

  run(): Promise<void> {
    if (!this.current) {
      this.state = "running";
      this.current = this.runOnce()
        .catch(() => {})
        .finally(() => {
          this.current = null;
        });
    }
    return this.current;
  }

  private async runOnce(): Promise<void> {
    if (!(await this.clf.available())) {
      this.state = "off";
      return;
    }
    try {
      for (;;) {
        const batch = this.store.pendingModel(BATCH);
        if (batch.length === 0) break;
        const verdicts = await this.clf.classify(
          batch.map((m) => ({ id: m.id, from: m.fromName ? `${m.fromName} <${m.fromAddr}>` : m.fromAddr, subject: m.subject })),
        );
        if (verdicts.size === 0) break;
        this.store.setModelVerdicts(verdicts);
      }
    } finally {
      this.state = "idle";
    }
  }
}
