import { randomUUID } from "node:crypto";
import { Pool } from "pg";

/** Only TEST_DATABASE_URL, never DATABASE_URL: these tests create and drop schemas. */
export const pgTestUrl = process.env.TEST_DATABASE_URL?.trim() ?? "";

async function probe(): Promise<boolean> {
  if (!pgTestUrl) return false;
  const pool = new Pool({ connectionString: pgTestUrl, connectionTimeoutMillis: 1500 });
  try {
    await pool.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await pool.end().catch(() => {});
  }
}

export const pgAvailable = await probe();

/** A pool whose search_path is a fresh schema; `drop()` removes the schema and ends both pools. */
export async function freshSchema(prefix: string): Promise<{ pool: Pool; schema: string; drop(): Promise<void> }> {
  const schema = `${prefix}_${randomUUID().replace(/-/g, "")}`;
  const admin = new Pool({ connectionString: pgTestUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: pgTestUrl, options: `-c search_path=${schema},public` });
  return {
    pool,
    schema,
    drop: async () => {
      await pool.end().catch(() => {});
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await admin.end().catch(() => {});
    },
  };
}
