import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 轻量 D1Database 适配器，基于 bun:sqlite 内存库并执行真实 migrations/0001_init.sql。
 */
export function createTestD1(): D1Database {
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const migrationSql = readFileSync(
    join(import.meta.dir, "..", "migrations", "0001_init.sql"),
    "utf8"
  );
  sqlite.exec(migrationSql);

  function makeStatement(query: string, bound: unknown[] = []) {
    return {
      bind(...values: unknown[]) {
        return makeStatement(query, values);
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const stmt = sqlite.query(query);
        const row = stmt.get(...(bound as never[])) as Record<string, unknown> | null;
        if (!row) return null;
        if (colName) return (row[colName] as T) ?? null;
        return row as T;
      },
      async all<T = Record<string, unknown>>() {
        const stmt = sqlite.query(query);
        const results = stmt.all(...(bound as never[])) as T[];
        return { results, success: true, meta: {} };
      },
      async run() {
        const stmt = sqlite.query(query);
        const info = stmt.run(...(bound as never[])) as {
          changes: number;
          lastInsertRowid: number | bigint;
        };
        return {
          success: true,
          results: [],
          meta: {
            changes: info.changes,
            last_row_id: Number(info.lastInsertRowid),
          },
        };
      },
    };
  }

  return {
    prepare(query: string) {
      return makeStatement(query);
    },
  } as unknown as D1Database;
}
