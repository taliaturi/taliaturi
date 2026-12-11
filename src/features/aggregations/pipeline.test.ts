import { describe, expect, it } from "vitest";
import {
  newStage,
  parseSavedPipelines,
  pipelineText,
  pipelineUpTo,
  savePipeline,
  stagesFromText,
  stageValue,
  STAGES,
  type StageDraft,
} from "./pipeline";
import { parseShell } from "../../lib/shellSyntax";

const stage = (operator: string, body: string, enabled = true): StageDraft => ({
  id: operator,
  operator,
  body,
  enabled,
});

describe("pipeline editor", () => {
  it("offers templates that read as valid stages", () => {
    for (const { operator } of STAGES) {
      expect(stageValue(newStage(operator)).ok, operator).toBe(true);
    }
  });

  it("builds what each stage shows from the stages before it that are turned on", () => {
    const stages = [stage("$match", '{ status: "paid" }'), stage("$limit", "5", false), stage("$count", '"n"')];

    expect(pipelineUpTo(stages, 1)).toEqual({ stages: [{ $match: { status: "paid" } }], error: null });
    expect(pipelineUpTo(stages, 2).stages).toEqual([{ $match: { status: "paid" } }, { $count: "n" }]);
  });

  it("stops at the first stage that can't be read", () => {
    const stages = [stage("$match", "{ status: paid }"), stage("$limit", "5")];
    const { error } = pipelineUpTo(stages, 1);

    expect(error?.index).toBe(0);
    expect(error?.message).toContain("put text in quotes");
    expect(stageValue(stage("match", "{}"))).toEqual({ ok: false, error: "Choose a stage, such as $match" });
  });

  it("goes to text and back", () => {
    const stages = [stage("$match", '{ _id: ObjectId("65a000000000000000000001") }'), stage("$sort", "{ at: -1 }")];
    const text = pipelineText(stages);

    expect(parseShell(text)).toEqual([
      { $match: { _id: { $oid: "65a000000000000000000001" } } },
      { $sort: { at: -1 } },
    ]);
    const back = stagesFromText(text);
    expect(back.ok && back.stages.map(({ operator, body }) => [operator, body])).toEqual([
      ["$match", '{ _id: ObjectId("65a000000000000000000001") }'],
      ["$sort", "{ at: -1 }"],
    ]);
    expect(stagesFromText("{ $match: {} }").ok).toBe(true);
    expect(stagesFromText("[{ status: 1 }]")).toEqual({
      ok: false,
      error: "Stage 1 must have exactly one operator, such as $match",
    });
    expect(stagesFromText("[{").ok).toBe(false);
  });

  it("saves pipelines by name and reads back only valid ones", () => {
    const saved = savePipeline([], "Paid", [stage("$match", "{}", false)]);
    const replaced = savePipeline(saved, "paid", [stage("$count", '"n"')]);

    expect(replaced).toHaveLength(1);
    expect(replaced[0].name).toBe("paid");
    expect(replaced[0].stages).toEqual([{ operator: "$count", body: '"n"', enabled: true }]);
    expect(parseSavedPipelines({ saved: [...replaced, { id: 1 }, { id: "x", name: "y", stages: [{}] }] })).toEqual(
      replaced,
    );
    expect(parseSavedPipelines(null)).toEqual([]);
  });
});
