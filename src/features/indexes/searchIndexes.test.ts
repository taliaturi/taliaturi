import { describe, expect, it } from "vitest";
import { parseShell } from "../../lib/shellSyntax";
import { describeStatus, newIndexProblem, TEMPLATES } from "./searchIndexes";

describe("search indexes", () => {
  it("offer definitions that read as valid documents", () => {
    expect(parseShell(TEMPLATES.search.definition)).toEqual({ mappings: { dynamic: true } });
    expect(parseShell(TEMPLATES.vectorSearch.definition)).toMatchObject({
      fields: [{ type: "vector", numDimensions: 1536 }],
    });
  });

  it("say their status in words", () => {
    expect(describeStatus("READY", true)).toEqual({ text: "Ready", tone: "ready" });
    expect(describeStatus("BUILDING", false)).toEqual({ text: "Building", tone: "working" });
    expect(describeStatus("BUILDING", true).text).toBe("Rebuilding, still answering");
    expect(describeStatus("FAILED", false).tone).toBe("failed");
  });

  it("need a free name", () => {
    expect(newIndexProblem(" ", [])).toBe("Enter a name for the index");
    expect(newIndexProblem("default", ["default"])).toBe("An index named default already exists");
    expect(newIndexProblem("vectors", ["default"])).toBeNull();
  });
});
