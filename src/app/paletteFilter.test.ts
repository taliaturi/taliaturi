import { describe, expect, it } from "vitest";
import { paletteScore } from "./paletteFilter";

describe("paletteScore", () => {
  it("ranks a collection whose name starts with the text above a command whose letters merely contain it", () => {
    const collection = paletteScore("products shop Local MongoDB", "prod");
    const command = paletteScore("Export database… Database shop", "prod");

    expect(collection).toBe(1);
    expect(command).toBeGreaterThan(0);
    expect(command).toBeLessThan(collection);
  });

  it("puts the start of a word before the middle of one", () => {
    const word = paletteScore("Recent web orders orders shop", "web");
    const inside = paletteScore("cobwebs shop", "web");

    expect(word).toBeGreaterThan(inside);
    expect(inside).toBeGreaterThan(0);
  });

  it("matches text over several words from their start", () => {
    expect(paletteScore("Recent web orders orders shop Local saved filter", "recent web")).toBe(1);
    expect(paletteScore("Query history queries run recent", "history quer")).toBe(0.9);
  });

  it("ignores case and the spaces around the text, and shows everything when nothing is typed", () => {
    expect(paletteScore("Settings preferences", "  SETT ")).toBe(1);
    expect(paletteScore("anything", "")).toBe(1);
  });

  it("takes text with special characters literally", () => {
    expect(paletteScore("fs.files shop", "fs.f")).toBe(1);
    expect(paletteScore("a(b) shop", "(b")).toBe(0.7);
  });

  it("hides what doesn't match at all", () => {
    expect(paletteScore("customers shop", "zzz")).toBe(0);
  });
});
