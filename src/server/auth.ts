import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { OAuth2Client, type Credentials } from "google-auth-library";
import { NeedsSignInError } from "./provider.ts";

export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const PROFILE_URL = "https://gmail.googleapis.com/gmail/v1/users/me/profile";

export type AuthStatus = "signed_out" | "ok" | "needs_signin";

interface StoredTokens {
  tokens: Credentials;
  email: string | null;
}

export interface AuthOptions {
  fetchImpl?: typeof fetch;
  client?: OAuth2Client;
}

function isInvalidGrant(e: unknown): boolean {
  const err = e as { message?: string; response?: { data?: { error?: string } } };
  return err?.response?.data?.error === "invalid_grant" || /invalid_grant/.test(err?.message ?? "");
}

export class GoogleAuth {
  private oauth: OAuth2Client;
  private tokensPath: string;
  private fetchImpl: typeof fetch;
  private _status: AuthStatus = "signed_out";
  private _email: string | null = null;

  constructor(
    cfg: { clientId: string; clientSecret: string },
    tokensPath: string,
    opts: AuthOptions = {},
  ) {
    this.tokensPath = tokensPath;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.oauth = opts.client ?? new OAuth2Client(cfg.clientId, cfg.clientSecret);
    this.oauth.on("tokens", (t) => {
      // refresh responses omit refresh_token; keep the stored one
      this.save({ ...this.read()?.tokens, ...t }, this._email);
      this.oauth.setCredentials({ ...this.oauth.credentials, ...t });
    });
    const stored = this.read();
    if (stored?.tokens?.refresh_token) {
      this.oauth.setCredentials(stored.tokens);
      this._email = stored.email ?? null;
      this._status = "ok";
    }
  }

  authUrl(redirectUri: string): string {
    return this.oauth.generateAuthUrl({
      access_type: "offline",
      prompt: "consent",
      scope: [GMAIL_SCOPE],
      redirect_uri: redirectUri,
    });
  }

  async finish(code: string, redirectUri: string): Promise<void> {
    const { tokens } = await this.oauth.getToken({ code, redirect_uri: redirectUri });
    if (!tokens.refresh_token) throw new Error("Google did not return a refresh token; sign in again");
    this.oauth.setCredentials(tokens);
    const res = await this.fetchImpl(PROFILE_URL, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (!res.ok) throw new Error(`Could not read Gmail profile (${res.status})`);
    const profile = (await res.json()) as { emailAddress?: string };
    this._email = profile.emailAddress ?? null;
    this.save(tokens, this._email);
    this._status = "ok";
  }

  status(): AuthStatus {
    return this._status;
  }

  email(): string | null {
    return this._email;
  }

  client(): OAuth2Client {
    return this.oauth;
  }

  markNeedsSignIn(): void {
    this._status = "needs_signin";
  }

  /** Current access token (refreshing if needed). Throws NeedsSignInError when unusable. */
  async accessToken(): Promise<string> {
    if (this._status !== "ok") throw new NeedsSignInError("Sign in required");
    try {
      const { token } = await this.oauth.getAccessToken();
      if (!token) throw new Error("no access token");
      return token;
    } catch (e) {
      if (isInvalidGrant(e)) {
        this.markNeedsSignIn();
        throw new NeedsSignInError("Google sign-in expired");
      }
      throw e;
    }
  }

  private read(): StoredTokens | null {
    if (!existsSync(this.tokensPath)) return null;
    try {
      return JSON.parse(readFileSync(this.tokensPath, "utf8")) as StoredTokens;
    } catch {
      return null;
    }
  }

  private save(tokens: Credentials, email: string | null): void {
    mkdirSync(dirname(this.tokensPath), { recursive: true });
    writeFileSync(this.tokensPath, JSON.stringify({ tokens, email }), { mode: 0o600 });
    chmodSync(this.tokensPath, 0o600);
  }
}
