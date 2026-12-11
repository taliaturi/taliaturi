import { describe, expect, it, vi } from "vitest";
import { displayDate, localDate } from "./dates";

// Node reads the time zone again when TZ changes.
vi.stubEnv("TZ", "Europe/Rome");

describe("dates", () => {
  it("are shown in local time, with milliseconds only when there are some", () => {
    expect(localDate("2023-11-14T22:13:20.000Z")).toBe("2023-11-14 23:13:20");
    expect(localDate("2023-07-01T22:30:00.250Z")).toBe("2023-07-02 00:30:00.250");
  });

  it("leave what isn't an ISO date alone", () => {
    expect(localDate("Date(99999999999999999)")).toBe("Date(99999999999999999)");
    expect(localDate("2023-11-14")).toBe("2023-11-14");
  });

  it("say on hover what they show", () => {
    expect(displayDate("2023-11-14T22:13:20.000Z", "local")).toEqual({
      text: "2023-11-14 23:13:20",
      hint: "Local time (UTC+01:00); in UTC 2023-11-14T22:13:20.000Z",
    });
    expect(displayDate("2023-07-01T10:00:00.000Z", "local").hint).toMatch(/UTC\+02:00/);
    expect(displayDate("2023-11-14T22:13:20.000Z", "utc")).toEqual({
      text: "2023-11-14T22:13:20.000Z",
      hint: "2023-11-14T22:13:20.000Z (UTC)",
    });
  });
});
