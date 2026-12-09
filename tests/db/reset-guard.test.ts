import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

describe("db:reset production guard", () => {
  it("refuses in production even with --yes (before touching any database)", () => {
    const r = spawnSync("npx", ["tsx", "src/db/scripts.ts", "reset", "--yes"], {
      shell: true,
      encoding: "utf8",
      // Bogus URL: if the guard were missing this would fail on connection, never reset a real DB.
      env: { ...process.env, NODE_ENV: "production", DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/guard_probe_test" },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/refusing to reset: NODE_ENV is "production"/);
  });
});
