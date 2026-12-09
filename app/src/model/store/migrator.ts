import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool, type PoolClient } from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Default directory containing numbered `.sql` migration files. */
export const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, "../../../migrations");

const CREATE_SCHEMA_MIGRATIONS_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;

/**
 * List `.sql` migration filenames in `migrationsDir` in deterministic lexicographical order.
 */
export async function listMigrationFiles(
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<string[]> {
  const entries = await fs.readdir(migrationsDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function applySingleMigration(
  client: PoolClient,
  filename: string,
  sql: string,
): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query(sql);
    await client.query(
      "INSERT INTO schema_migrations (filename) VALUES ($1)",
      [filename],
    );
    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Preserve the original migration failure if rollback itself fails.
    }
    throw err;
  }
}

/**
 * Run all unapplied `.sql` migrations inside individual transactions and return the applied filenames.
 */
export async function runMigrations(
  pool: Pool,
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<string[]> {
  const files = await listMigrationFiles(migrationsDir);
  const client = await pool.connect();

  try {
    await client.query(CREATE_SCHEMA_MIGRATIONS_SQL);

    const { rows } = await client.query<{ filename: string }>(
      "SELECT filename FROM schema_migrations ORDER BY filename ASC",
    );
    const applied = new Set(rows.map((row) => row.filename));
    const newlyApplied: string[] = [];

    for (const filename of files) {
      if (applied.has(filename)) {
        continue;
      }
      const sql = await fs.readFile(path.join(migrationsDir, filename), "utf8");
      await applySingleMigration(client, filename, sql);
      newlyApplied.push(filename);
    }

    return newlyApplied;
  } finally {
    client.release();
  }
}

/** Migrates the database at `connectionString` on a pool of its own, closed afterwards. */
export async function migrateDatabase(connectionString: string): Promise<string[]> {
  const pool = new Pool({ connectionString });
  try {
    return await runMigrations(pool);
  } finally {
    await pool.end();
  }
}
