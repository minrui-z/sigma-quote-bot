import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Store } from '../../src/store.ts';

type Row = Record<string, unknown>;
export type TestDatabase = D1Database & { close(): void; sqlite: DatabaseSync };

/** Real SQLite, including foreign keys, triggers, JSON SQL, and transaction rollback. */
export function createTestDb(throughMigration = Infinity): TestDatabase {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = fileURLToPath(new URL('../../migrations/', import.meta.url));
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql') && parseInt(name, 10) <= throughMigration).sort()) {
    sqlite.exec(readFileSync(`${migrations}/${file}`, 'utf8'));
  }
  const meta = (changes = 0) => ({ changes, duration: 0, last_row_id: 0, changed_db: changes > 0, size_after: 0, rows_read: 0, rows_written: changes });
  class Statement {
    constructor(readonly sql: string, readonly args: SQLInputValue[] = []) {}
    bind(...values: SQLInputValue[]) { return new Statement(this.sql, values); }
    async first<T>(column?: string): Promise<T | null> {
      const row = sqlite.prepare(this.sql).get(...this.args) as Row | undefined;
      return row ? (column ? row[column] : { ...row }) as T : null;
    }
    async all<T>(): Promise<D1Result<T>> {
      const rows = sqlite.prepare(this.sql).all(...this.args) as Row[];
      return { success: true, results: rows.map((row) => ({ ...row }) as T), meta: meta() };
    }
    async run<T>(): Promise<D1Result<T>> {
      const result = sqlite.prepare(this.sql).run(...this.args);
      return { success: true, results: [], meta: meta(Number(result.changes)) };
    }
    async raw(): Promise<unknown[][]> {
      return (await this.all<Row>()).results.map((row) => Object.values(row));
    }
  }
  const db = {
    sqlite,
    prepare(sql: string) { return new Statement(sql); },
    async batch(statements: Statement[]) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const statement of statements) {
          const prepared = sqlite.prepare(statement.sql);
          if (prepared.columns().length) results.push(await statement.all());
          else results.push(await statement.run());
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    async exec(sql: string) { sqlite.exec(sql); return { count: 1, duration: 0 }; },
    close() { sqlite.close(); },
  };
  return db as unknown as TestDatabase;
}

export function createTestStore(maxQueries = 1000): Store & { db: TestDatabase } {
  return new Store(createTestDb(), maxQueries) as Store & { db: TestDatabase };
}
