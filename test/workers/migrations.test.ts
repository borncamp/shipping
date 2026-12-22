import { describe, expect, it } from "vitest";
import { migrationNames, splitStatements } from "./helpers.js";

/**
 * Guards on the migration files themselves.
 *
 * `applySchema` splits on ";" and strips from "--" to end of line, both without
 * regard for string literals. A migration can therefore be valid SQL and still
 * be mis-applied by the harness. That has happened twice, each time surfacing
 * as SQLITE_ERROR across dozens of unrelated tests rather than as anything that
 * named the real cause.
 *
 * Checked by splitting exactly as the harness does and asserting each statement
 * still has balanced quotes -- which is the actual failure, rather than a
 * pattern that approximates it.
 */
const MIGRATIONS = Object.entries(
  import.meta.glob("../../migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<
    string,
    string
  >,
).sort(([a], [b]) => a.localeCompare(b));

describe("migration files", () => {
  it("are numbered consecutively from 0001, with no gaps or duplicates", () => {
    const numbers = migrationNames().map((name) => Number(name.slice(0, 4)));
    expect(numbers).toEqual(numbers.map((_, index) => index + 1));
  });

  for (const [path, sql] of MIGRATIONS) {
    const name = path.replace(/^.*\//, "");

    it(`${name} survives the harness splitter intact`, () => {
      const broken = splitStatements(sql).filter(
        (statement) => (statement.match(/'/g) ?? []).length % 2 !== 0,
      );
      // An odd number of quotes means a split landed inside a string literal,
      // i.e. the statement contains a ";" or "--" that needs rewording.
      expect(broken.map((s) => s.slice(0, 80))).toEqual([]);
    });
  }
});
