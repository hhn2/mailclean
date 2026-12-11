import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  clientId: string;
  clientSecret: string;
  ollamaModel: string;
  dataDir: string;
}

export function loadConfig(root: string = process.cwd()): Config {
  const file = join(root, "config.local.json");
  if (!existsSync(file)) {
    throw new Error(
      `config.local.json not found at ${file}. Copy config.example.json to config.local.json and fill in clientId and clientSecret.`,
    );
  }
  let raw: { clientId?: string; clientSecret?: string; ollamaModel?: string };
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`config.local.json is not valid JSON: ${(e as Error).message}`);
  }
  if (!raw.clientId || !raw.clientSecret) {
    throw new Error("config.local.json must contain clientId and clientSecret");
  }
  return {
    clientId: raw.clientId,
    clientSecret: raw.clientSecret,
    ollamaModel: raw.ollamaModel || "qwen2.5:7b",
    dataDir: join(homedir(), "Library", "Application Support", "MailClean"),
  };
}
