import { describe, expect, it, vi } from "vitest";
import { ModelPass, OllamaClassifier } from "./model.ts";
import { Store } from "./store.ts";
import type { MessageMeta } from "../core/types.ts";

interface Call {
  url: string;
  init?: RequestInit;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function chatReply(content: unknown): Response {
  return json({ message: { role: "assistant", content: typeof content === "string" ? content : JSON.stringify(content) } });
}

function stub(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { f, calls };
}

function requestItems(init?: RequestInit): { id: string }[] {
  const body = JSON.parse(String(init?.body));
  const user = body.messages.find((m: { role: string }) => m.role === "user").content;
  return JSON.parse(user);
}

// answers "marketing" for every item it is shown
function answerAll(verdict = "marketing") {
  return (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/tags")) return json({ models: [{ name: "qwen2.5:7b" }] });
    return chatReply({ results: requestItems(init).map((i) => ({ id: i.id, verdict })) });
  };
}

function unsure(id: string): MessageMeta {
  return {
    id,
    threadId: "t" + id,
    fromName: "Pat Person",
    fromAddr: "pat@example.com",
    subject: "hello " + id,
    date: 1000,
    unread: true,
    labels: ["INBOX", "CATEGORY_PROMOTIONS"], // one medium signal: rule verdict "unsure"
    listUnsubscribe: null,
    listUnsubscribePost: null,
  };
}

function seed(n: number): Store {
  const s = new Store(":memory:");
  s.upsertMessages(Array.from({ length: n }, (_, i) => unsure(String(i))));
  return s;
}

const chatCalls = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/api/chat"));

describe("OllamaClassifier.available", () => {
  it("is true when the model is listed", async () => {
    const { f } = stub(() => json({ models: [{ name: "qwen2.5:7b" }] }));
    expect(await new OllamaClassifier("qwen2.5:7b", undefined, f).available()).toBe(true);
  });

  it("matches name:latest when configured name has no tag", async () => {
    const { f } = stub(() => json({ models: [{ name: "llama3:latest" }] }));
    expect(await new OllamaClassifier("llama3", undefined, f).available()).toBe(true);
  });

  it("does not match a different tag", async () => {
    const { f } = stub(() => json({ models: [{ name: "qwen2.5:14b" }] }));
    expect(await new OllamaClassifier("qwen2.5:7b", undefined, f).available()).toBe(false);
  });

  it("is false when the model is not pulled", async () => {
    const { f } = stub(() => json({ models: [] }));
    expect(await new OllamaClassifier("qwen2.5:7b", undefined, f).available()).toBe(false);
  });

  it("is false (no throw) on connection refused, bad status or bad body", async () => {
    const refused = stub(() => {
      throw new TypeError("fetch failed");
    });
    expect(await new OllamaClassifier("m", undefined, refused.f).available()).toBe(false);
    const bad = stub(() => json({}, 500));
    expect(await new OllamaClassifier("m", undefined, bad.f).available()).toBe(false);
    const junk = stub(() => new Response("nope"));
    expect(await new OllamaClassifier("m", undefined, junk.f).available()).toBe(false);
  });
});

describe("OllamaClassifier.classify", () => {
  it("posts to /api/chat with stream:false, a schema format, and only name/address/subject", async () => {
    const { f, calls } = stub((_u, init) =>
      chatReply({ results: requestItems(init).map((i, n) => ({ id: i.id, verdict: n === 0 ? "marketing" : "keep" })) }),
    );
    const clf = new OllamaClassifier("qwen2.5:7b", "http://127.0.0.1:11434", f);
    const out = await clf.classify([
      { id: "a", from: "Shop <deals@shop.com>", subject: "Sale" },
      { id: "b", from: "Mom <mom@x.com>", subject: "Dinner" },
    ]);
    expect(out).toEqual(new Map([["a", "marketing"], ["b", "keep"]]));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://127.0.0.1:11434/api/chat");
    expect(calls[0].init?.method).toBe("POST");
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body.model).toBe("qwen2.5:7b");
    expect(body.stream).toBe(false);
    expect(body.format).toEqual({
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
    });
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[0].content).toMatch(/marketing/);
    expect(body.messages[0].content).toMatch(/keep/);
    const shown = requestItems(calls[0].init);
    expect(shown).toHaveLength(2);
    expect(shown[0]).toEqual({ id: shown[0].id, from: "Shop <deals@shop.com>", subject: "Sale" });
  });

  it("returns an empty map for malformed JSON without throwing", async () => {
    const { f } = stub(() => chatReply("this is not json {"));
    const clf = new OllamaClassifier("m", undefined, f);
    expect(await clf.classify([{ id: "a", from: "x", subject: "y" }])).toEqual(new Map());
  });

  it("returns an empty map on http error, network error, or wrong shape", async () => {
    const items = [{ id: "a", from: "x", subject: "y" }];
    expect((await new OllamaClassifier("m", undefined, stub(() => json({}, 500)).f).classify(items)).size).toBe(0);
    const boom = stub(() => {
      throw new TypeError("fetch failed");
    });
    expect((await new OllamaClassifier("m", undefined, boom.f).classify(items)).size).toBe(0);
    expect((await new OllamaClassifier("m", undefined, stub(() => chatReply({ results: "x" })).f).classify(items)).size).toBe(0);
  });

  it("drops unknown ids and invalid verdicts", async () => {
    const { f } = stub((_u, init) => {
      const [first] = requestItems(init);
      return chatReply({
        results: [
          { id: first.id, verdict: "keep" },
          { id: "zzz-unknown", verdict: "marketing" },
          { id: requestItems(init)[1].id, verdict: "spam" },
        ],
      });
    });
    const clf = new OllamaClassifier("m", undefined, f);
    const out = await clf.classify([
      { id: "a", from: "x", subject: "1" },
      { id: "b", from: "y", subject: "2" },
    ]);
    expect(out).toEqual(new Map([["a", "keep"]]));
  });

  it("drops an item answered twice with conflicting verdicts, in either order", async () => {
    for (const order of [["keep", "marketing"], ["marketing", "keep"]]) {
      const { f } = stub((_u, init) => {
        const [a, b] = requestItems(init);
        return chatReply({
          results: [...order.map((verdict) => ({ id: a.id, verdict })), { id: b.id, verdict: "marketing" }],
        });
      });
      const out = await new OllamaClassifier("m", undefined, f).classify([
        { id: "a", from: "x", subject: "1" },
        { id: "b", from: "y", subject: "2" },
      ]);
      expect(out).toEqual(new Map([["b", "marketing"]]));
    }
  });

  it("accepts an item answered twice with the same verdict", async () => {
    const { f } = stub((_u, init) => {
      const [a] = requestItems(init);
      return chatReply({ results: [{ id: a.id, verdict: "marketing" }, { id: a.id, verdict: "marketing" }] });
    });
    const out = await new OllamaClassifier("m", undefined, f).classify([{ id: "a", from: "x", subject: "1" }]);
    expect(out).toEqual(new Map([["a", "marketing"]]));
  });

  it("aborts a hung request after the timeout and returns an empty map", async () => {
    const { f } = stub(
      (_u, init) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
        }),
    );
    const clf = new OllamaClassifier("m", undefined, f, 20);
    expect((await clf.classify([{ id: "a", from: "x", subject: "y" }])).size).toBe(0);
  });
});

describe("ModelPass", () => {
  it("classifies 60 pending in 3 batches and stores verdicts", async () => {
    const store = seed(60);
    const { f, calls } = stub(answerAll("marketing"));
    const pass = new ModelPass(store, new OllamaClassifier("qwen2.5:7b", undefined, f));
    await pass.run();
    expect(chatCalls(calls)).toHaveLength(3);
    expect(store.pendingModel(1000)).toHaveLength(0);
    expect(store.inboxMessages().every((m) => m.modelVerdict === "marketing")).toBe(true);
    expect(pass.status()).toEqual({ state: "idle", remaining: 0 });
  });

  it("is off when unavailable: no chat calls, messages stay unsure", async () => {
    const store = seed(5);
    const { f, calls } = stub(() => json({ models: [] }));
    const pass = new ModelPass(store, new OllamaClassifier("qwen2.5:7b", undefined, f));
    await pass.run();
    expect(chatCalls(calls)).toHaveLength(0);
    expect(store.pendingModel(1000)).toHaveLength(5);
    expect(pass.status()).toEqual({ state: "off", remaining: 5 });
  });

  it("status counts pending in SQL instead of loading rows", async () => {
    const store = seed(5);
    const { f } = stub(() => json({ models: [] }));
    const pass = new ModelPass(store, new OllamaClassifier("qwen2.5:7b", undefined, f));
    const load = vi.spyOn(store, "pendingModel");
    expect(pass.status().remaining).toBe(5);
    expect(load).not.toHaveBeenCalled();
  });

  it("stops after a pass that makes no progress", async () => {
    const store = seed(30);
    const { f, calls } = stub((url) =>
      url.endsWith("/api/tags") ? json({ models: [{ name: "qwen2.5:7b" }] }) : chatReply({ results: [] }),
    );
    const pass = new ModelPass(store, new OllamaClassifier("qwen2.5:7b", undefined, f));
    await pass.run();
    expect(chatCalls(calls)).toHaveLength(1);
    expect(pass.status()).toEqual({ state: "idle", remaining: 30 });
  });

  it("stores only answered items when some indexes are missing; the rest stay pending", async () => {
    const store = seed(4);
    let chats = 0;
    const { f } = stub((url, init) => {
      if (url.endsWith("/api/tags")) return json({ models: [{ name: "qwen2.5:7b" }] });
      // first batch: answer 2 of 4; the retry batch (the 2 left): answer nothing
      const answered = chats++ === 0 ? requestItems(init).slice(0, 2) : [];
      return chatReply({ results: answered.map((i) => ({ id: i.id, verdict: "marketing" })) });
    });
    const pass = new ModelPass(store, new OllamaClassifier("qwen2.5:7b", undefined, f));
    await pass.run();
    expect(store.inboxMessages().filter((m) => m.modelVerdict === "marketing")).toHaveLength(2);
    expect(pass.status().remaining).toBe(2);
  });

  it("shares one promise between concurrent runs and reports running", async () => {
    const store = seed(10);
    const { f, calls } = stub(answerAll("keep"));
    const pass = new ModelPass(store, new OllamaClassifier("qwen2.5:7b", undefined, f));
    const a = pass.run();
    const b = pass.run();
    expect(a).toBe(b);
    expect(pass.status().state).toBe("running");
    await a;
    expect(chatCalls(calls)).toHaveLength(1);
    expect(pass.status().state).toBe("idle");
  });

  it("never rejects when ollama errors", async () => {
    const store = seed(3);
    const { f } = stub((url) => {
      if (url.endsWith("/api/tags")) return json({ models: [{ name: "qwen2.5:7b" }] });
      throw new TypeError("fetch failed");
    });
    const pass = new ModelPass(store, new OllamaClassifier("qwen2.5:7b", undefined, f));
    await expect(pass.run()).resolves.toBeUndefined();
    expect(pass.status()).toEqual({ state: "idle", remaining: 3 });
  });
});
