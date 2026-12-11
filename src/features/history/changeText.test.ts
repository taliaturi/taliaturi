import { describe, expect, it } from "vitest";
import { describeChange, formatAgo } from "./changeText";
import { LOCALE } from "../../lib/format";

describe("describeChange", () => {
  it("names what was done", () => {
    expect(describeChange({ kind: "setValue", path: "customer.email" })).toBe("Changed customer.email");
    expect(describeChange({ kind: "renameField", path: "customer.mail", to: "customer.email" })).toBe(
      "Renamed customer.mail to email",
    );
    expect(describeChange({ kind: "removeField", path: "coupon" })).toBe("Removed coupon");
    expect(describeChange({ kind: "addField", path: "note" })).toBe("Added note");
    expect(describeChange({ kind: "deleteDocument", path: null })).toBe("Deleted the document");
    expect(describeChange({ kind: "bulkChange", path: "Set status in 3 documents" })).toBe("Set status in 3 documents");
  });
});

describe("formatAgo", () => {
  const now = new Date(2026, 9, 15, 12, 0).getTime();

  it("says how long ago, roughly", () => {
    expect(formatAgo(now - 20_000, now)).toBe("just now");
    expect(formatAgo(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(formatAgo(now - 3 * 3_600_000, now)).toBe("3 h ago");
    expect(formatAgo(now - 30 * 3_600_000, now)).toBe("yesterday");
    expect(formatAgo(now - 4 * 86_400_000, now)).toBe("4 days ago");
    expect(formatAgo(now + 5_000, now)).toBe("just now");
  });

  it("gives the date for older changes", () => {
    expect(formatAgo(now - 30 * 86_400_000, now)).toBe(new Date(now - 30 * 86_400_000).toLocaleDateString(LOCALE, { dateStyle: "medium" }));
  });
});
