import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDbPool } from '../../src/db/client.ts';
import { createMigrationPool, runMigrations } from '../../src/db/migrate.ts';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../src/db/migrations', import.meta.url));
const JOURNAL_PATH = path.join(MIGRATIONS_DIR, 'meta', '_journal.json');
const ONLINE_DB_URL = process.env.OPENMOTION_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;

const CORE_CLOUD_TABLES = [
  'users',
  'workspaces',
  'workspace_members',
  'projects',
  'project_files',
  'project_versions',
  'assets',
  'asset_versions',
  'upload_tickets',
  'jobs',
  'idempotency_receipts',
  'agent_turns',
  'agent_chats',
  'agent_chat_messages',
  'games',
  'game_web_publications',
  'game_interaction_stats',
  'user_feedback',
];

function stripSqlComments(sqlText: string): string {
  return sqlText
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/-->\s*statement-breakpoint/g, ' ');
}

describe('Database migrations contract', () => {
  it('enforces strictly monotonic journal ordering, non-empty SQL, and rolling-deploy safety', async () => {
    const journalRaw = await readFile(JOURNAL_PATH, 'utf8');
    const journal = JSON.parse(journalRaw) as {
      dialect?: string;
      entries: Array<{ idx: number; when: number; tag: string }>;
    };
    assert.equal(journal.dialect, 'postgresql');
    assert.ok(Array.isArray(journal.entries) && journal.entries.length > 0, 'Expected at least one migration entry');

    const sqlFiles = (await readdir(MIGRATIONS_DIR))
      .filter((name) => name.endsWith('.sql'))
      .sort();
    assert.equal(sqlFiles.length, journal.entries.length, 'SQL files and journal entries must match 1:1');

    let previousWhen = -1;
    for (let i = 0; i < journal.entries.length; i += 1) {
      const entry = journal.entries[i]!;
      assert.equal(entry.idx, i, `Expected contiguous idx ${i}, got ${entry.idx}`);
      assert.ok(
        Number.isFinite(entry.when) && entry.when > previousWhen,
        `Migration ${entry.tag} timestamp ${entry.when} must be strictly greater than ${previousWhen}`,
      );
      previousWhen = entry.when;

      const expectedFile = `${entry.tag}.sql`;
      assert.ok(sqlFiles.includes(expectedFile), `Missing SQL file for journal tag: ${expectedFile}`);
      assert.equal(sqlFiles[i], expectedFile, `SQL file ordering mismatch at index ${i}`);

      const rawSql = await readFile(path.join(MIGRATIONS_DIR, expectedFile), 'utf8');
      const executableSql = stripSqlComments(rawSql).trim();
      assert.ok(executableSql.length > 0, `Migration ${expectedFile} must contain non-empty executable SQL`);

      assert.doesNotMatch(
        executableSql,
        /\bDROP\s+TABLE\b/i,
        `Migration ${expectedFile} contains destructive DROP TABLE unsafe for rolling two-replica deployments`,
      );
      assert.doesNotMatch(
        executableSql,
        /\bTRUNCATE\b(?:\s+TABLE)?/i,
        `Migration ${expectedFile} contains destructive TRUNCATE unsafe for rolling two-replica deployments`,
      );
    }
  });

  it('disables the 30s statement_timeout on migration pools unless explicitly overridden', async () => {
    const connectionString = 'postgres://postgres:postgres@127.0.0.1:5432/opengame';
    const defaultMigrationPool = createMigrationPool({ connectionString });
    const overriddenMigrationPool = createMigrationPool({ connectionString, statementTimeoutMs: 300_000 });
    try {
      assert.equal(defaultMigrationPool.options.statement_timeout, 0);
      assert.equal(overriddenMigrationPool.options.statement_timeout, 300_000);
      assert.ok(
        defaultMigrationPool.listenerCount('error') >= 1,
        'Expected createDbPool to attach a default error listener for idle-client disconnects',
      );
    } finally {
      await Promise.all([defaultMigrationPool.end(), overriddenMigrationPool.end()]);
    }
  });

  it(
    'bootstraps a fresh PostgreSQL schema and runs runMigrations idempotently twice consecutively',
    { skip: !ONLINE_DB_URL },
    async () => {
      const baseUrl = ONLINE_DB_URL!;
      const adminPool = createDbPool({ connectionString: baseUrl, max: 2, allowExitOnIdle: true });
      const tempDbName = `opengame_mig_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      let targetUrl = baseUrl;
      let createdTempDb = false;

      try {
        try {
          await adminPool.query(`CREATE DATABASE "${tempDbName}"`);
          const parsed = new URL(baseUrl);
          parsed.pathname = `/${tempDbName}`;
          targetUrl = parsed.toString();
          createdTempDb = true;
        } catch {
          // Fall back to the provided test database if the role lacks CREATEDB.
          targetUrl = baseUrl;
        }

        await runMigrations({ connectionString: targetUrl });
        await runMigrations({ connectionString: targetUrl });

        const checkPool = createDbPool({ connectionString: targetUrl, max: 2, allowExitOnIdle: true });
        try {
          const { rows } = await checkPool.query<{ table_name: string }>(
            `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
          );
          const present = new Set(rows.map((row) => row.table_name));
          for (const table of CORE_CLOUD_TABLES) {
            assert.ok(present.has(table), `Expected core cloud table "${table}" to exist after migrations`);
          }
        } finally {
          await checkPool.end();
        }
      } finally {
        if (createdTempDb) {
          // Prefer a graceful DROP DATABASE first so recently closed backends are not raced
          // with 57P01; fall back to WITH (FORCE) only if a session is still lingering.
          const droppedCleanly = await adminPool
            .query(`DROP DATABASE IF EXISTS "${tempDbName}"`)
            .then(() => true, () => false);
          if (!droppedCleanly) {
            await adminPool.query(`DROP DATABASE IF EXISTS "${tempDbName}" WITH (FORCE)`).catch(() => undefined);
          }
        }
        await adminPool.end();
      }
    },
  );
});
