import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OAuth2Client } from "google-auth-library";
import { describe, expect, it } from "vitest";
import { GoogleAuth, WrongAccountError } from "./auth.ts";
import { NeedsSignInError } from "./provider.ts";

class FakeClient extends OAuth2Client {
  failWith: Error | null = null;
  async getToken(): Promise<any> {
    return { tokens: { access_token: "at", refresh_token: "rt" }, res: null };
  }
  async getAccessToken(): Promise<any> {
    if (this.failWith) throw this.failWith;
    return { token: "at" };
  }
}

const cfg = { clientId: "id", clientSecret: "s" };
const profile = (async () =>
  new Response(JSON.stringify({ emailAddress: "me@example.com" }))) as unknown as typeof fetch;
const tmp = () => join(mkdtempSync(join(tmpdir(), "mc-auth-")), "tokens.json");

describe("GoogleAuth", () => {
  it("authUrl requests offline access, consent, and only gmail.modify", () => {
    const a = new GoogleAuth(cfg, tmp(), { client: new FakeClient(cfg.clientId, cfg.clientSecret) });
    const u = new URL(a.authUrl("http://127.0.0.1:4747/oauth/callback"));
    expect(u.searchParams.get("access_type")).toBe("offline");
    expect(u.searchParams.get("prompt")).toBe("consent");
    expect(u.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/gmail.modify");
  });

  it("signed_out -> ok after finish; stores email; tokens file is 0600", async () => {
    const path = tmp();
    const a = new GoogleAuth(cfg, path, { client: new FakeClient("id", "s"), fetchImpl: profile });
    expect(a.status()).toBe("signed_out");
    await a.finish("code", "http://127.0.0.1:4747/oauth/callback");
    expect(a.status()).toBe("ok");
    expect(a.email()).toBe("me@example.com");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // a new instance reads the saved tokens
    const b = new GoogleAuth(cfg, path, { client: new FakeClient("id", "s") });
    expect(b.status()).toBe("ok");
    expect(b.email()).toBe("me@example.com");
  });

  it("re-saves refreshed tokens, keeping the refresh token, at 0600", async () => {
    const path = tmp();
    const client = new FakeClient("id", "s");
    const a = new GoogleAuth(cfg, path, { client, fetchImpl: profile });
    await a.finish("code", "r");
    writeFileSync(path, readFileSync(path), { mode: 0o644 });
    client.emit("tokens", { access_token: "new" });
    const saved = JSON.parse(readFileSync(path, "utf8"));
    expect(saved.tokens).toMatchObject({ access_token: "new", refresh_token: "rt" });
    expect(saved.email).toBe("me@example.com");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("refuses a different account and keeps the old tokens", async () => {
    const path = tmp();
    const client = new FakeClient("id", "s");
    const a = new GoogleAuth(cfg, path, { client, fetchImpl: profile });
    await a.finish("code", "r");
    const before = readFileSync(path, "utf8");
    const other = new FakeClient("id", "s");
    other.getToken = async () => {
      other.emit("tokens", { access_token: "at2", refresh_token: "rt2" }); // like the real client
      return { tokens: { access_token: "at2", refresh_token: "rt2" }, res: null } as any;
    };
    const b = new GoogleAuth(cfg, path, {
      client: other,
      fetchImpl: (async () => new Response(JSON.stringify({ emailAddress: "Other@Example.com" }))) as unknown as typeof fetch,
    });
    const err = await b.finish("code", "r").catch((e) => e);
    expect(err).toBeInstanceOf(WrongAccountError);
    expect(err.message).toBe(
      "You signed in as Other@Example.com but this MailClean is set up for me@example.com. Delete the data folder to switch accounts.",
    );
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(b.email()).toBe("me@example.com");
    expect(b.status()).toBe("ok");
    expect(other.credentials.refresh_token).toBe("rt");
  });

  it("accepts the same account again, ignoring case", async () => {
    const path = tmp();
    const a = new GoogleAuth(cfg, path, { client: new FakeClient("id", "s"), fetchImpl: profile });
    await a.finish("code", "r");
    const upper = (async () => new Response(JSON.stringify({ emailAddress: "ME@example.com" }))) as unknown as typeof fetch;
    const b = new GoogleAuth(cfg, path, { client: new FakeClient("id", "s"), fetchImpl: upper });
    await b.finish("code", "r");
    expect(b.status()).toBe("ok");
  });

  it("invalid_grant -> needs_signin and NeedsSignInError", async () => {
    const client = new FakeClient("id", "s");
    const a = new GoogleAuth(cfg, tmp(), { client, fetchImpl: profile });
    await a.finish("code", "r");
    expect(await a.accessToken()).toBe("at");
    client.failWith = new Error("invalid_grant");
    await expect(a.accessToken()).rejects.toBeInstanceOf(NeedsSignInError);
    expect(a.status()).toBe("needs_signin");
  });
});
