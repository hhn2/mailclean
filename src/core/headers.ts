export type UnsubscribeOption =
  | { kind: "one-click"; url: string }
  | { kind: "open"; url: string }
  | { kind: "mailto"; url: string }
  | { kind: "none" };

const ENCODED_WORD = /=\?([^?\s]+)\?([BbQq])\?([^?]*)\?=/g;

function decodeWord(whole: string, charset: string, enc: string, text: string): string {
  try {
    const cs = charset.replace(/\*.*$/, ""); // drop RFC 2231 language suffix
    const decoder = new TextDecoder(cs); // throws RangeError on unknown charset
    let bytes: Uint8Array;
    if (enc.toUpperCase() === "B") {
      bytes = Uint8Array.from(Buffer.from(text, "base64"));
    } else {
      const q = text.replace(/_/g, " ");
      const out: number[] = [];
      for (let i = 0; i < q.length; i++) {
        const hex = q.slice(i + 1, i + 3);
        if (q[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(hex)) {
          out.push(parseInt(hex, 16));
          i += 2;
        } else {
          out.push(q.charCodeAt(i) & 0xff);
        }
      }
      bytes = Uint8Array.from(out);
    }
    return decoder.decode(bytes);
  } catch {
    return whole;
  }
}

function decodeRfc2047(s: string): string {
  // whitespace between adjacent encoded words is not significant
  const joined = s.replace(/(\?=)\s+(?==\?)/g, "$1");
  return joined.replace(ENCODED_WORD, decodeWord);
}

export function parseFrom(raw: string): { name: string; addr: string } {
  try {
    const s = (raw ?? "").trim();
    const angle = s.match(/<([^<>]*)>\s*$/);
    let addr: string;
    let namePart: string;
    if (angle) {
      addr = angle[1];
      namePart = s.slice(0, angle.index);
    } else {
      const bare = s.match(/[^\s<>"(),;:]+@[^\s<>"(),;:]+/);
      addr = bare ? bare[0] : "";
      namePart = bare ? s.replace(bare[0], "") : "";
    }
    addr = addr.trim().toLowerCase();
    if (!addr.includes("@")) addr = "";
    let name = namePart.trim();
    if (name.startsWith('"') && name.endsWith('"') && name.length >= 2) {
      name = name.slice(1, -1).replace(/\\(.)/g, "$1");
    }
    name = decodeRfc2047(name).trim();
    return { name: name || addr, addr };
  } catch {
    return { name: "", addr: "" };
  }
}

export function parseUnsubscribe(listUnsub: string | null, listUnsubPost: string | null): UnsubscribeOption {
  if (!listUnsub) return { kind: "none" };
  const urls: string[] = [];
  for (const m of listUnsub.matchAll(/<([^<>]*)>/g)) {
    const u = m[1].replace(/\s+/g, "");
    if (u) urls.push(u);
  }
  const https = urls.find((u) => /^https:\/\//i.test(u));
  const http = urls.find((u) => /^https?:\/\//i.test(u));
  const mailto = urls.find((u) => /^mailto:/i.test(u));
  const oneClick = /List-Unsubscribe\s*=\s*One-Click/i.test(listUnsubPost ?? "");
  if (https && oneClick) return { kind: "one-click", url: https };
  const open = https ?? http;
  if (open) return { kind: "open", url: open };
  if (mailto) return { kind: "mailto", url: mailto };
  return { kind: "none" };
}
