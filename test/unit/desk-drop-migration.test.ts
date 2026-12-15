// Migration 0016 drops reading_desk, the On your desk side table. The approved
// plan for removing the feature (REL-71) promises that saved readings stay
// unchanged: a reading that held a desk slot must survive the drop with every
// column intact. This runs the real migrations on a scratch database, stopping
// at 0015 so the slot exists, then applies 0016 through the same runner.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "../../scripts/pg-lib/migrate";
import { quoteIdentifier, withDatabase } from "../helpers/file-database";
import { testDatabaseUrl } from "../helpers/test-database";

const TENANT = "usr_desk_drop";
const READING = "rd_desk_slot";
const scratch = `desk_drop_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const adminUrl = withDatabase(testDatabaseUrl(), "postgres");
const scratchUrl = withDatabase(testDatabaseUrl(), scratch);

async function withAdmin<T>(work: (admin: pg.Client) => Promise<T>): Promise<T> {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    return await work(admin);
  } finally {
    await admin.end();
  }
}

afterAll(async () => {
  await withAdmin((admin) => admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(scratch)} WITH (FORCE)`));
});

describe("migration 0016 drops reading_desk and keeps the reading in the slot", () => {
  it("leaves the saved reading's row unchanged and removes the table", async () => {
    await withAdmin((admin) => admin.query(`CREATE DATABASE ${quoteIdentifier(scratch)}`));
    const client = new pg.Client({ connectionString: scratchUrl });
    await client.connect();
    try {
      const files = readMigrations();
      const before = files.filter((file) => file.version !== "0016");
      await migrate(client, before);
      await client.query(
        `INSERT INTO readings (tenant_id, id, key_prefix, url, url_hash, status, created_at, updated_at,
           content_type, content_status, content_bytes, content_sha256)
         VALUES ($1, $2, 'readings/2026/12/15T000000Z-rd_desk_slot', 'https://example.com/saved',
           $3, 'ready', now(), now(), 'text/html', 'captured', 1, $4)`,
        [TENANT, READING, "c".repeat(64), "d".repeat(64)],
      );
      await client.query(
        "INSERT INTO reading_desk (tenant_id, reading_id, position, added_at) VALUES ($1, $2, 1, now())",
        [TENANT, READING],
      );
      const readingRow = async () =>
        (await client.query("SELECT * FROM readings WHERE tenant_id = $1 AND id = $2", [TENANT, READING])).rows;
      const savedBefore = await readingRow();
      expect(savedBefore).toHaveLength(1);

      const applied = await migrate(client, files);
      expect(applied.map((file) => file.name)).toEqual(["drop_reading_desk"]);

      expect((await client.query("SELECT to_regclass('reading_desk') AS table")).rows[0]).toEqual({ table: null });
      expect(await readingRow()).toEqual(savedBefore);
    } finally {
      await client.end();
    }
  });
});
