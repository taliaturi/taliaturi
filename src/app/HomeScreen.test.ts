import { describe, expect, it } from "vitest";
import { timeAgo } from "./HomeScreen";

describe("times ago", () => {
  const now = new Date(2026, 9, 25, 12, 0).getTime();
  const minutes = (count: number) => now - count * 60_000;

  it("read as a person would say them", () => {
    expect(timeAgo(minutes(0), now)).toBe("just now");
    expect(timeAgo(minutes(5), now)).toBe("5 min ago");
    expect(timeAgo(minutes(180), now)).toBe("3 h ago");
    expect(timeAgo(minutes(30 * 60), now)).toBe("yesterday");
    // In English whatever the system's language.
    expect(timeAgo(minutes(5 * 24 * 60), now)).toBe("20 Oct");
  });
});
