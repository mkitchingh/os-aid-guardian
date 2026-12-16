// A tiny stand-in for Cloudflare D1, backed by Node's built-in SQLite, so the
// enrollment and admin queries are tested against a real database with the
// real migrations.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

type Val = string | number | null;

class Stmt {
  constructor(private db: DatabaseSync, private sql: string, private args: Val[] = []) {}
  bind(...args: Val[]) {
    return new Stmt(this.db, this.sql, args);
  }
  private params() {
    // D1 uses ?1, ?2; node:sqlite accepts those as positional too.
    return this.args.map((a) => (a === undefined ? null : a));
  }
  async first<T>(col?: string): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.params()) as Record<string, unknown> | undefined;
    if (!row) return null;
    return (col ? row[col] : { ...row }) as T;
  }
  async all<T>() {
    return { results: (this.db.prepare(this.sql).all(...this.params()) as Record<string, unknown>[]).map((r) => ({ ...r })) as T[] };
  }
  async run() {
    this.db.prepare(this.sql).run(...this.params());
    return { success: true };
  }
}

export function makeD1(): D1Database & { raw: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
  for (const f of readdirSync(dir).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  return {
    raw: db,
    prepare: (sql: string) => new Stmt(db, sql),
    batch: async (stmts: Stmt[]) => Promise.all(stmts.map((s) => s.run())),
  } as unknown as D1Database & { raw: DatabaseSync };
}
