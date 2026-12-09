import { describe, expect, it } from "vitest";
import { localDateString } from "@/engine/dates";

describe("localDateString", () => {
  it("keeps Sunday 9 PM Chicago on Sunday (not Monday UTC)", () => {
    const d = new Date("2026-01-12T03:00:00Z");
    expect(localDateString(d, "America/Chicago")).toBe("2026-01-11");
    expect(localDateString(d, "UTC")).toBe("2026-01-12");
  });
  it("handles month and year boundaries", () => {
    expect(localDateString(new Date("2026-01-01T03:00:00Z"), "America/Chicago")).toBe("2025-12-31");
    expect(localDateString(new Date("2026-12-31T23:30:00Z"), "Asia/Tokyo")).toBe("2027-01-01");
  });
  it("rejects an invalid timezone", () => {
    expect(() => localDateString(new Date(), "Not/AZone")).toThrow(RangeError);
  });
});
