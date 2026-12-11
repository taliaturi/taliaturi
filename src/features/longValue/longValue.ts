import { LOCALE } from "../../lib/format";
// Long texts read better decoded: a JWT as its header and claims, JSON written into a string
// indented, Base64 as the text it holds.

export type Decoded =
  | { format: "jwt"; header: unknown; payload: unknown; times: { claim: string; at: string }[] }
  | { format: "json"; text: string }
  | { format: "base64"; text: string }
  | { format: "url"; parameters: [string, string][] };

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function decodeBase64(text: string): string | null {
  try {
    const normal = text.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normal + "=".repeat((4 - (normal.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

const readable = (text: string) => {
  if (!text) return false;
  // Control characters other than line breaks and tabs mean binary data.
  const control = [...text].filter((character) => /[\u0000-\u0008\u000e-\u001f\u007f]/.test(character)).length;
  return control === 0;
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const TIME_CLAIMS = ["exp", "iat", "nbf", "auth_time"];

// What a text is, decoded, or null when it is just text.
export function decode(text: string): Decoded | null {
  const trimmed = text.trim();

  const parts = trimmed.split(".");
  if (
    parts.length === 3 &&
    parts.slice(0, 2).every((part) => BASE64URL.test(part)) &&
    /^[A-Za-z0-9_-]*$/.test(parts[2])
  ) {
    const header = parseJson(decodeBase64(parts[0]) ?? "");
    const payload = parseJson(decodeBase64(parts[1]) ?? "");
    if (header && typeof header === "object" && "alg" in header && payload && typeof payload === "object") {
      const times = TIME_CLAIMS.flatMap((claim) => {
        const value = (payload as Record<string, unknown>)[claim];
        return typeof value === "number" ? [{ claim, at: new Date(value * 1000).toISOString() }] : [];
      });
      return { format: "jwt", header, payload, times };
    }
  }

  if (/^[[{]/.test(trimmed)) {
    const value = parseJson(trimmed);
    if (value !== undefined && typeof value === "object")
      return { format: "json", text: JSON.stringify(value, null, 2) };
  }

  if (/^https?:\/\/\S+\?\S+$/.test(trimmed)) {
    try {
      const parameters = [...new URL(trimmed).searchParams.entries()];
      if (parameters.length > 0) return { format: "url", parameters };
    } catch {
      // Not a URL after all.
    }
  }

  if (trimmed.length >= 16 && trimmed.length % 4 === 0 && BASE64.test(trimmed)) {
    const decoded = decodeBase64(trimmed);
    if (decoded && readable(decoded)) return { format: "base64", text: decoded };
  }

  return null;
}

export const FORMAT_LABELS: Record<Decoded["format"], string> = {
  jwt: "JSON Web Token",
  json: "JSON",
  base64: "Base64",
  url: "URL",
};

// "1,234 characters, 1,240 bytes"
export function describeSize(text: string): string {
  const characters = [...text].length;
  const bytes = new TextEncoder().encode(text).length;
  const lines = text.split("\n").length;
  return [
    `${characters.toLocaleString(LOCALE)} character${characters === 1 ? "" : "s"}`,
    bytes !== characters && `${bytes.toLocaleString(LOCALE)} bytes`,
    lines > 1 && `${lines.toLocaleString(LOCALE)} lines`,
  ]
    .filter(Boolean)
    .join(", ");
}
