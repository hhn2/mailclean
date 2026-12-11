import { describe, expect, it, vi } from "vitest";
import { oneClick } from "./unsubscribe.ts";

describe("oneClick", () => {
  it("POSTs the exact one-click request", async () => {
    const f = vi.fn(async () => new Response("", { status: 200 }));
    const r = await oneClick("https://shop.com/u?x=1", f as unknown as typeof fetch);
    expect(r).toEqual({ ok: true, status: 200 });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://shop.com/u?x=1");
    expect(init.method).toBe("POST");
    expect(init.body).toBe("List-Unsubscribe=One-Click");
    expect(init.redirect).toBe("manual");
    expect(new Headers(init.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("refuses http without fetching", async () => {
    const f = vi.fn();
    const r = await oneClick("http://shop.com/u", f as unknown as typeof fetch);
    expect(r.ok).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("treats a redirect as not ok", async () => {
    const f = async () => new Response("", { status: 302 });
    expect(await oneClick("https://shop.com/u", f as unknown as typeof fetch)).toEqual({ ok: false, status: 302 });
  });

  it("treats a timeout as not ok", async () => {
    const f = async () => {
      throw new DOMException("timed out", "TimeoutError");
    };
    expect(await oneClick("https://shop.com/u", f as unknown as typeof fetch)).toEqual({ ok: false, status: 0 });
  });
});
