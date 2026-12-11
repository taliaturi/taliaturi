import { describe, expect, it } from "vitest";
import { layout, overlaps, type LayoutEdge, type LayoutNode } from "./layout";

const node = (id: string, height = 120): LayoutNode => ({ id, width: 200, height });

describe("diagram layout", () => {
  const nodes = ["orders", "customers", "products", "reviews", "logs", "audit", "sessions"].map((id, index) =>
    node(id, 80 + index * 20),
  );
  const edges: LayoutEdge[] = [
    { from: "orders", to: "customers" },
    { from: "orders", to: "products" },
    { from: "reviews", to: "products" },
    { from: "reviews", to: "customers" },
  ];
  const placed = layout(nodes, edges);
  const box = (id: string) => ({ ...placed[id], ...nodes.find((entry) => entry.id === id)! });
  const centre = (id: string) => ({ x: box(id).x + box(id).width / 2, y: box(id).y + box(id).height / 2 });
  const distance = (a: string, b: string) => Math.hypot(centre(a).x - centre(b).x, centre(a).y - centre(b).y);

  it("never overlaps two boxes, and starts at the margin", () => {
    for (const a of nodes) {
      for (const b of nodes) {
        if (a.id !== b.id) expect(overlaps(box(a.id), box(b.id)), `${a.id} and ${b.id}`).toBe(false);
      }
    }
    expect(Math.min(...nodes.map((entry) => placed[entry.id].x))).toBe(48);
    expect(Math.min(...nodes.map((entry) => placed[entry.id].y))).toBe(48);
  });

  it("puts related collections closer than unrelated ones", () => {
    expect(distance("orders", "customers")).toBeLessThan(distance("orders", "sessions"));
    expect(distance("reviews", "products")).toBeLessThan(distance("reviews", "logs"));
  });

  it("draws the same every time, and copes with little", () => {
    expect(layout(nodes, edges)).toEqual(placed);
    expect(layout([], [])).toEqual({});
    expect(layout([node("only")], [{ from: "only", to: "only" }])).toEqual({ only: { x: 48, y: 48 } });
  });
});
