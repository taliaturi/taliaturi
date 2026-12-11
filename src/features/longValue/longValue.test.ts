import { describe, expect, it } from "vitest";
import { decode, describeSize } from "./longValue";

const base64url = (value: unknown) =>
  btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

describe("long values", () => {
  it("decode a JSON Web Token, with its times as dates", () => {
    const token = `${base64url({ alg: "HS256", typ: "JWT" })}.${base64url({ sub: "ada", exp: 1792281600 })}.c2lnbmF0dXJl`;
    expect(decode(token)).toEqual({
      format: "jwt",
      header: { alg: "HS256", typ: "JWT" },
      payload: { sub: "ada", exp: 1792281600 },
      times: [{ claim: "exp", at: "2026-10-18T00:00:00.000Z" }],
    });
    // Three dotted words are not a token.
    expect(decode("a.b.c")).toBeNull();
  });

  it("indent JSON written into a string", () => {
    expect(decode(' {"a":[1,2]} ')).toEqual({ format: "json", text: '{\n  "a": [\n    1,\n    2\n  ]\n}' });
    expect(decode("{ not json")).toBeNull();
  });

  it("decode Base64 holding text, and not binary data", () => {
    expect(decode(btoa("hello, this is a secret note"))).toEqual({
      format: "base64",
      text: "hello, this is a secret note",
    });
    expect(decode(btoa(String.fromCharCode(0, 1, 2, 3, 250, 251, 252, 253, 0, 1, 2, 3)))).toBeNull();
    expect(decode("abcdefghijklmnop")).toBeNull();
  });

  it("list the parameters of a URL", () => {
    expect(decode("https://example.com/cb?code=abc%20d&state=xyz")).toEqual({
      format: "url",
      parameters: [
        ["code", "abc d"],
        ["state", "xyz"],
      ],
    });
  });

  it("describe a text's size", () => {
    expect(describeSize("abc")).toBe("3 characters");
    expect(describeSize("è\nx")).toBe("3 characters, 4 bytes, 2 lines");
  });
});
