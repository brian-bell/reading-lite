// Operator tooling guards: the contracts that keep an operator command, a
// deploy, or a provider batch from damaging production. Each refusal fails
// closed — nothing remote, durable, or paid happens on the refusal path. Also
// the summary eval's OpenAI prices, which must be the spend guard's.

import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runBatch } from "../../scripts/corpus-lib/batch/run";
import type { PersistedSidecar } from "../../scripts/corpus-lib/batch/types";
import { corpusReembedCommand, type CorpusReembedDeps } from "../../scripts/ops-lib/commands/corpus-reembed";
import { manifestToRows, writeReadingRows } from "../../scripts/pg-lib/manifest-rows";
import { readMigrations } from "../../scripts/pg-lib/migrate";
import { embeddingModel, WORKERS_AI_EMBEDDING_MODEL } from "../../src/modules/embeddings/models";
import { parseTenantId } from "../../src/control-plane/ids";
import { pgModelCallStoreFor } from "../../src/modules/stores/postgres/model-call-store";
import { ManifestSchema } from "../../src/schemas/manifest";
import { vectorLiteral } from "../../src/modules/db/sql";
import { sha256Hex } from "../../src/services";
import { batchSpendAuthority } from "../helpers/operator-spend";
import { useRolledBackSql } from "../helpers/pg-rollback";
import { checkWipeDeployGate } from "../../scripts/lib/wipe-deploy-gate";
import { spawnWrangler } from "../../scripts/lib/wrangler-cli";
import { runCli } from "../../scripts/ops-lib/cli";
import { corpusRefreshStatusCommand, type RefreshStatusDeps } from "../../scripts/ops-lib/commands/corpus-refresh-status";
import { LOCAL_DATABASE_URL } from "../../scripts/pg-lib/local-postgres";
import { neonHttpsSession, POSTGRES_READ_TIMED_OUT, type SqlStatement } from "../../scripts/pg-lib/neon-https";
import { sqlFromConnectionString, type Sql } from "../../src/modules/db/sql";
import { neonConfig } from "@neondatabase/serverless";
import pg from "pg";
import { deployWorkerCommand, type DeployWorkerDeps } from "../../scripts/ops-lib/commands/deploy-worker";
import {
  deploySecretRequirement,
  inspectWorkerSecrets,
  type DeploySecretTarget,
} from "../../scripts/ops-lib/deploy-secrets-preflight";
import type { CommandIo } from "../../scripts/ops-lib/contract";
import { defaultRegistry } from "../../scripts/ops-lib/registry";
import type { MigrationFile } from "../../scripts/pg-lib/migrate";
import {
  APP_FIXTURE_PACK_COMMAND,
  APP_FIXTURE_PACK_PATH,
  buildAppFixturePack,
  serializeAppFixturePack,
} from "../fixtures/app-fixture-pack";
import {
  APP_SAMPLE_LIBRARY_PATH,
  buildAppSampleLibrary,
  serializeAppSampleLibrary,
} from "../fixtures/app-sample-library";
import { harness, manifest, row } from "../helpers/batch-run-harness";
import { EVALUATION_CANDIDATES, EVALUATION_CASES } from "../../scripts/summarizer-eval/fixtures";
import { estimateCostUsd } from "../../scripts/summarizer-eval/scoring";
import { buildSummarizeRequestBody } from "../../src/modules/openai-summarizer";
import { withOperatorPaidFetch } from "../../scripts/ops-lib/operator-spend";
import { actualPaidCost, PAID_PRICE_CATALOG_VERSION, quotePaidRequest } from "../../src/modules/paid-pricing";

const repoRoot = path.resolve(import.meta.dirname, "../..");

function captureIo(): { io: CommandIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, out, err };
}

describe("ops registry", () => {
  // The --tenant gate is single-homed in scripts/ops-lib/tenant-flag.ts, so one
  // loop over the registry pins it for every command that touches tenant data.
  it("fails every corpus and export command closed without --tenant (exit 2)", async () => {
    // Commands whose own required arguments are parsed before the tenant
    // selector; this argv satisfies them so the failure is the tenant's.
    const MINIMAL_ARGV: Record<string, string[]> = {
      "corpus ingest": ["--dir", "/md"],
      "corpus drop": ["rd_f"],
      "corpus purge-connections": ["--id", "rd_0123456789"],
    };
    const gated = defaultRegistry.commands.filter((c) => c.group === "corpus" || c.group === "export");
    expect(gated.map((c) => `${c.group} ${c.name}`).sort()).toEqual([
      "corpus audit",
      "corpus drop",
      "corpus ingest",
      "corpus purge-connections",
      "corpus recover",
      "corpus redact-key-echoes",
      "corpus reembed",
      "corpus refresh-connections",
      "corpus refresh-neighbours",
      "corpus refresh-status",
      "corpus refresh-tensions",
      "corpus sweep",
      "export cancel",
      "export inspect",
    ]);
    for (const cmd of gated) {
      const { io, err } = captureIo();
      const route = `${cmd.group} ${cmd.name}`;
      expect(await runCli([cmd.group, cmd.name, ...(MINIMAL_ARGV[route] ?? [])], { io }), route).toBe(2);
      expect(err.join("\n"), route).toContain("--tenant is required");
    }
  });

  it("rejects --execute on every read-only command (exit 2)", async () => {
    for (const cmd of defaultRegistry.commands.filter((c) => c.safety === "read-only")) {
      const { io } = captureIo();
      expect(await runCli([cmd.group, cmd.name, "--execute"], { io }), `${cmd.group} ${cmd.name}`).toBe(2);
    }
  });
});

describe("ops deploy worker", () => {
  const pending: MigrationFile = { version: "0006", name: "reading_source_date", sql: "-- 0006", checksum: "0006".repeat(8) };
  const PRODUCTION = ["--env", "production", "--execute", "--database-url-env", "PRODUCTION_DATABASE_URL"];

  function deps(options: { migrateFails?: boolean; connectFails?: boolean; drift?: boolean; env?: Record<string, string> } = {}) {
    const order: string[] = [];
    const err: string[] = [];
    const runWrangler = vi.fn(async () => {
      order.push("wrangler");
      return 0;
    });
    const connect = vi.fn(async () => {
      order.push("migrations");
      if (options.connectFails) throw new Error("connect ECONNREFUSED 10.0.0.1:5432");
      return {
        async query(text: string) {
          if (options.migrateFails && text === pending.sql) throw new Error('relation "readings" does not exist');
          // planMigrations' probe; an absent table means nothing is applied yet.
          if (text.includes("to_regclass")) return { rows: [{ present: Boolean(options.drift) }] };
          // Drift: a recorded migration with no file on disk.
          if (options.drift && text.includes("FROM schema_migrations")) {
            return { rows: [{ version: "0001", name: "vanished", checksum: "c".repeat(8) }] };
          }
          return { rows: [] };
        },
        async end() {},
      };
    });
    const built: DeployWorkerDeps = {
      io: { stdout: () => {}, stderr: (text) => err.push(text) },
      runWrangler,
      validateTenantActivation: vi.fn(async () => ({ ok: true, message: "already enabled" })),
      readDeploySecrets: vi.fn(async () => ({
        ...deploySecretRequirement({ TENANT_PROVIDER_KEYS: "0", SUMMARIZER_PROVIDER: "anthropic" }),
        worker: "reading-lite",
        accountId: "account",
      })),
      checkDeploySecrets: vi.fn(async () => ({ ok: true, message: "reading-lite holds every required secret" })),
      checkHyperdriveBinding: vi.fn(() => ({ ok: true, bound: false }) as const),
      env: options.env ?? { PRODUCTION_DATABASE_URL: "postgres://production", STAGING_DATABASE_URL: "postgres://staging" },
      readMigrations: () => (options.drift ? [] : [pending]),
      connect,
    };
    return { built, order, err, runWrangler, connect };
  }

  it("applies pending migrations before the upload", async () => {
    const { built, order } = deps();
    expect(await deployWorkerCommand.run(PRODUCTION, built)).toBe(0);
    expect(order).toEqual(["migrations", "wrangler"]);
  });

  it("uploads nothing when the migration fails, the database is unreachable, history drifted, or the URL is unset", async () => {
    const cases = [
      ["migration SQL fails", { migrateFails: true }, "migrations FAILED; nothing uploaded"],
      ["database unreachable", { connectFails: true }, "migrations FAILED; nothing uploaded"],
      ["drift", { drift: true }, "Migration drift"],
      ["URL unset", { env: {} }, "PRODUCTION_DATABASE_URL is not set"],
    ] as const;
    for (const [label, options, message] of cases) {
      const { built, err, runWrangler } = deps(options);
      expect(await deployWorkerCommand.run(PRODUCTION, built), label).toBe(1);
      expect(runWrangler, label).not.toHaveBeenCalled();
      expect(err.join("\n"), label).toContain(message);
    }
  });

  it("refuses an --env and --database-url-env that do not pair, before any remote call", async () => {
    const cases = [
      ["production", "STAGING_DATABASE_URL", "names the staging database"],
      ["staging", "PRODUCTION_DATABASE_URL", "names the production database"],
      ["production", "NEON_DEV_DATABASE_URL", "does not name a production database"],
      ["production", "DATABASE_URL", "does not name a production database"],
    ] as const;
    for (const [env, name, message] of cases) {
      const { built, runWrangler, connect } = deps();
      await expect(deployWorkerCommand.run(["--env", env, "--execute", "--database-url-env", name], built), name).rejects.toThrow(
        message,
      );
      expect(built.checkHyperdriveBinding, name).not.toHaveBeenCalled();
      expect(built.validateTenantActivation, name).not.toHaveBeenCalled();
      expect(connect, name).not.toHaveBeenCalled();
      expect(runWrangler, name).not.toHaveBeenCalled();
    }
  });

  // reading-lite-gh341.13 step 1: with TENANT_PROVIDER_KEYS=1 a Worker without
  // PROVIDER_KEY_SECRET cannot open any reader's key, so the deploy must
  // refuse it; with the switch off, the deployment keys are what it needs.
  it("refuses before migrations when the Worker lacks a secret its TENANT_PROVIDER_KEYS setting requires", async () => {
    const STAGING = ["--env", "staging", "--execute", "--database-url-env", "STAGING_DATABASE_URL"];
    const cases = [
      ["switch on, no PROVIDER_KEY_SECRET", "1", ["AUTH_ROOT_SECRET", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"], "missing PROVIDER_KEY_SECRET"],
      ["switch off, no deployment keys", "0", ["AUTH_ROOT_SECRET", "PROVIDER_KEY_SECRET"], "missing OPENAI_API_KEY, ANTHROPIC_API_KEY"],
      ["secret list unreadable", "1", null, "could not read reading-lite-staging's secret names"],
    ] as const;
    for (const [label, switchValue, held, message] of cases) {
      const { built, err, runWrangler, connect } = deps();
      const target: DeploySecretTarget = {
        ...deploySecretRequirement({ TENANT_PROVIDER_KEYS: switchValue, SUMMARIZER_PROVIDER: "anthropic" }),
        worker: "reading-lite-staging",
        accountId: "account",
      };
      built.readDeploySecrets = vi.fn(async () => target);
      built.checkDeploySecrets = (t) =>
        inspectWorkerSecrets(t, async () => {
          if (!held) throw new Error("Cloudflare activation inspection HTTP 403");
          return held.map((name) => ({ name, type: "secret_text" }));
        });
      expect(await deployWorkerCommand.run(STAGING, built), label).toBe(2);
      expect(err.join("\n"), label).toContain(message);
      expect(connect, label).not.toHaveBeenCalled();
      expect(runWrangler, label).not.toHaveBeenCalled();
    }
  });

  it("deploys with the switch on once PROVIDER_KEY_SECRET is held, and says when the rollback keys are gone", async () => {
    const { built, err, order } = deps({ env: { STAGING_DATABASE_URL: "postgres://staging" } });
    built.readDeploySecrets = vi.fn(async () => ({
      ...deploySecretRequirement({ TENANT_PROVIDER_KEYS: "1", SUMMARIZER_PROVIDER: "anthropic" }),
      worker: "reading-lite-staging",
      accountId: "account",
    }));
    built.checkDeploySecrets = (t) =>
      inspectWorkerSecrets(t, async () => [
        { name: "AUTH_ROOT_SECRET", type: "secret_text" },
        { name: "PROVIDER_KEY_SECRET", type: "secret_text" },
      ]);
    expect(await deployWorkerCommand.run(["--env", "staging", "--execute", "--database-url-env", "STAGING_DATABASE_URL"], built)).toBe(0);
    expect(order).toEqual(["migrations", "wrangler"]);
    expect(err.join("\n")).toContain(
      "rollback unavailable, switching TENANT_PROVIDER_KEYS off would need OPENAI_API_KEY, ANTHROPIC_API_KEY",
    );
  });

  it("blocks on unfinished wipes or either wipe-queue backlog, and fails closed on an unreadable count", async () => {
    const queues = [
      { queue_name: "reading-lite-wipe", queue_id: "a".repeat(32) },
      { queue_name: "reading-lite-wipe-dlq", queue_id: "b".repeat(32) },
    ];
    const ok = (result: unknown) => ({ success: true, result });
    const gate = (overrides: Record<string, unknown>, unfinishedWipes: () => Promise<number>) => {
      const payloads: Record<string, unknown> = {
        list: { ...ok(queues), result_info: { page: 1, total_pages: 1 } },
        wipe: ok({ backlog_count: 0 }),
        dlq: ok({ backlog_count: 0 }),
        ...overrides,
      };
      const fetcher = async (input: string | URL | Request) => {
        const url = String(input);
        const key = url.includes("/metrics") ? (url.includes("b".repeat(32)) ? "dlq" : "wipe") : "list";
        return Response.json(payloads[key]);
      };
      return checkWipeDeployGate({ accountId: "account", token: "secret", unfinishedWipes, fetch: fetcher as typeof fetch });
    };

    await expect(gate({}, async () => 0)).resolves.toEqual({
      unfinished: 0,
      queues: { "reading-lite-wipe": 0, "reading-lite-wipe-dlq": 0 },
    });
    await expect(gate({}, async () => 1), "unfinished wipe").rejects.toThrow(/refusing/i);
    await expect(gate({ wipe: ok({ backlog_count: 1 }) }, async () => 0), "wipe backlog").rejects.toThrow(/refusing/i);
    await expect(gate({ dlq: ok({ backlog_count: 1 }) }, async () => 0), "dlq backlog").rejects.toThrow(/refusing/i);
    await expect(
      gate({}, async () => {
        throw new Error("missing DATABASE_URL");
      }),
    ).rejects.toThrow("missing DATABASE_URL");
  });

  // deploy-worker, staging and the activation preflight launch wrangler this
  // way; this is the only pre-merge proof that it starts under the runner's Node.
  it("launches wrangler under the current Node", async () => {
    const child: ChildProcess = spawnWrangler(["--version"]);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (exit) => resolve(exit ?? 1));
    });
    const out = Buffer.concat(stdout).toString("utf8");
    const errText = Buffer.concat(stderr).toString("utf8");
    expect(code, errText).toBe(0);
    expect(out + errText).not.toMatch(/Please update your version of Node\.js|requires at least Node\.js/i);
    expect(out.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });
});

// The guard refuses every paid request whose catalog version is not the policy
// row's, so a release that raises the version without moving the row stops
// production's summaries, search and judges. Goal: the release moves it, and
// leaves the operator's budget and switch alone.
describe("a price catalog release", () => {
  const sql = useRolledBackSql();

  it("moves the deployed policy row from catalog 1 to the one this checkout quotes", async () => {
    await sql().query(
      `INSERT INTO system_policy
         (id, signup_mode, paid_work_enabled, policy_version, catalog_version, updated_at, daily_spend_microdollars)
       VALUES (1, 'open', false, 7, 1, '2026-09-28T00:00:00Z', 5000000)`,
    );
    const releases = readMigrations().filter((migration) => migration.sql.includes("UPDATE system_policy"));
    for (const release of releases) await sql().query(release.sql);

    expect(await sql().query(
      "SELECT catalog_version, policy_version, paid_work_enabled, daily_spend_microdollars::int AS budget FROM system_policy",
    )).toEqual([
      { catalog_version: PAID_PRICE_CATALOG_VERSION, policy_version: 7 + releases.length, paid_work_enabled: false, budget: 5_000_000 },
    ]);
  });
});

describe("corpus provider batches", () => {
  it("admits spend before the first pending sidecar, saves that sidecar before create, then settles", async () => {
    const h = harness({ rd_a: manifest("rd_a") });
    const events: string[] = [];
    const rpc = h.deps.spend.rpc;
    h.deps.spend = {
      ...h.deps.spend,
      rpc: async (body) => {
        events.push(String(body.kind));
        return rpc(body);
      },
    };
    const save = h.deps.saveSidecar;
    h.deps.saveSidecar = async (s) => {
      events.push(`sidecar:${s.phase}`);
      await save(s);
    };
    const create = h.batch.create;
    h.batch.create = vi.fn(async (requests: Array<{ custom_id: string }>) => {
      events.push("create");
      return create(requests);
    });

    const result = await runBatch([row("rd_a")], h.deps);

    expect(events).toEqual([
      "reserve_spend",
      "mark_spend_dispatched",
      "sidecar:activating",
      "sidecar:creating",
      "create",
      "sidecar:submitted",
      "settle_spend",
    ]);
    expect(result.spend).toMatchObject({ state: "settled", actualMicrodollars: 83 });
  });

  // Goal: a batch admitted under superseded rates is not repriced at today's.
  // Its results still land; its admitted maximum stays charged.
  it("holds the maximum of a batch admitted under another price catalog", async () => {
    const h = harness({ rd_a: manifest("rd_a") });
    await expect(
      runBatch([row("rd_a")], { ...h.deps, poll: { intervalMs: 1, maxPolls: 0 } }),
    ).rejects.toThrow(/did not end/);
    const submitted = h.getSidecar()!;
    submitted.spend!.quote.catalogVersion = 1;
    h.deps.loadSidecar = vi.fn(async () => submitted);

    const result = await runBatch([row("rd_a")], h.deps);

    expect(result.spend).toEqual({
      state: "held",
      maxMicrodollars: submitted.spend!.quote.maxMicrodollars,
      reason: "catalog_version",
    });
    expect(h.authority.kinds()).toEqual(["reserve_spend", "mark_spend_dispatched"]);
    expect(JSON.parse(h.store.get("readings/kp-rd_a/manifest.json")!).status).toBe("ready");
  });

  // A sidecar with no batch id means a create may have reached the provider.
  // Creating again could bill the same work twice, so the run stops instead.
  it("never creates a batch again over an ambiguous creating or activating sidecar", async () => {
    const ambiguous = { version: 2, provider: "anthropic", batchId: "", model: "m", resultsUrl: null, targets: [] } as const;
    const sidecars: PersistedSidecar[] = [
      { ...ambiguous, phase: "creating", processingStatus: "pending", targets: [] },
      { ...ambiguous, phase: "activating", processingStatus: "activating", targets: [] },
    ];
    for (const sidecar of sidecars) {
      const phase = sidecar.phase;
      const h = harness({ rd_a: manifest("rd_a") });
      h.deps.loadSidecar = vi.fn(async () => sidecar);
      await expect(runBatch([row("rd_a")], h.deps), phase).rejects.toThrow(/sidecar with no batch id/i);
      expect(h.batch.create, phase).not.toHaveBeenCalled();
      expect(h.r2.put, phase).not.toHaveBeenCalled();
      expect(h.deps.embed.embedMany, phase).not.toHaveBeenCalled();
    }
  });
});

const REFRESH_TENANT = "usr_1700450b-c2df-4421-8805-c308a63b4dea";
const CURSOR_TOKEN = "cursor-token-secret";
const DATABASE_SECRET = "postgres://reading:super-secret-value@db.example/reading_lite";

function refreshTarget(id = "rd_a") {
  return { id, key_prefix: `readings/${id}` };
}

function refreshCursor(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    token: CURSOR_TOKEN,
    run_at: "2026-11-01T03:07:13.000Z",
    budget_at: "2026-11-01T03:07:13.000Z",
    limit: 100,
    dispatched: 1,
    targets: [refreshTarget()],
    scan_offset: 1,
    candidates: [refreshTarget()],
    judge_offset: 1,
    pending: [],
    tension_limit: 100,
    tension_dispatched: 0,
    tension_candidates: [],
    tension_offset: 0,
    tension_pending: [],
    repair_candidates: [],
    repair_offset: 0,
    repair_pending: [],
    ...extra,
  });
}

function refreshDeps(options: {
  body?: string | null;
  etag?: string;
  lastModified?: string;
  present?: boolean;
  failQuery?: boolean;
  failIf?: (text: string) => boolean;
  listError?: Error;
  listMiss?: boolean;
  env?: Record<string, string | undefined>;
  r2Error?: Error;
}): {
  queries: string[];
  transactions: Array<{ readOnly?: boolean }>;
  r2Calls: string[];
  opened: string[];
  io: ReturnType<typeof captureIo>;
  key: string;
  deps: RefreshStatusDeps;
} {
  const queries: string[] = [];
  const transactions: Array<{ readOnly?: boolean }> = [];
  const r2Calls: string[] = [];
  const opened: string[] = [];
  const io = captureIo();
  const key = `u/${REFRESH_TENANT}/index/refresh-cursor.json`;
  return {
    queries,
    transactions,
    r2Calls,
    opened,
    io,
    key,
    deps: {
      io: io.io,
      env: options.env ?? { PRODUCTION_DATABASE_URL: DATABASE_SECRET },
      loadVars: () => ({ CORPUS_R2_SECRET_KEY: "r2-secret-value-not-printed" }),
      openHttps: () => {
        throw new Error("https transport opened on the postgres path");
      },
      openSql: (url: string): Sql => {
        opened.push(url);
        let aborted = false;
        const query: Sql["query"] = async <Row extends Record<string, unknown>>(text: string): Promise<Row[]> => {
          if (aborted) throw new Error("current transaction is aborted");
          queries.push(text);
          if (options.failQuery || options.failIf?.(text)) {
            aborted = true;
            throw new Error(`connect failed ${DATABASE_SECRET}`);
          }
          let rows: Record<string, unknown>[];
          if (text.includes("to_regclass")) rows = [{ present: options.present !== false }];
          else if (text.includes("FROM relationship_refresh_jobs") && text.includes("AS total")) {
            rows = [{ total: 2, with_result: 1, no_result: 1, recent_retry: 0 }];
          } else if (text.includes("FROM relationship_refresh_jobs") && text.includes("GROUP BY")) {
            rows = [{ run_at: "2026-11-01T03:07:13.000Z", n: 2, with_result: 1 }];
          } else if (text.includes("FROM relationship_refresh_jobs")) {
            rows = [{ reading_id: "rd_a", run_at: "2026-11-01T03:07:13.000Z", retry_at: null }];
          } else if (text.includes("FROM tension_refresh_jobs") && text.includes("AS total")) {
            rows = [{ total: 1, with_result: 1, no_result: 0, recent_retry: 0 }];
          } else if (text.includes("FROM tension_refresh_jobs") && text.includes("GROUP BY run_at")) {
            rows = [{ run_at: "2026-11-01T03:07:13.000Z", n: 1, with_result: 1 }];
          } else if (text.includes("AS verdict")) rows = [{ verdict: "none", n: 1 }];
          else if (text.includes("FROM tension_refresh_jobs")) rows = [];
          else if (text.includes("tension_rows")) {
            rows = [{ tension_rows: 1, readings_with_tensions: 1, dangling: 1, one_sided: 0 }];
          } else if (text.includes("tensions_judged")) rows = [{ n: 0 }];
          else if (text.includes("kind = 'tension'")) rows = [{ source_id: "rd_a", target_id: "rd_missing" }];
          else {
            aborted = true;
            throw new Error(`unexpected sql: ${text}`);
          }
          return rows as Row[];
        };
        return {
          query,
          async execute() {
            throw new Error("refresh status refused a write");
          },
          async transaction(run, opts) {
            if (opts?.readOnly !== true) throw new Error("refresh status opened a writable transaction");
            transactions.push({ readOnly: true });
            aborted = false;
            return run({ query, execute: async () => { throw new Error("refresh status refused a write"); } });
          },
          async end() {},
        };
      },
      openR2: () => {
        if (options.r2Error) throw options.r2Error;
        return {
          async get(objectKey: string) {
            r2Calls.push(`get ${objectKey}`);
            return options.body === undefined ? refreshCursor() : options.body;
          },
          async listObjects(prefix?: string) {
            r2Calls.push(`list ${prefix}`);
            if (options.listError) throw options.listError;
            if (options.body === null || options.listMiss) return [];
            return [{
              key: prefix ?? key,
              etag: options.etag ?? "abc12345",
              lastModified: options.lastModified ?? "2026-11-01T03:07:20.000Z",
            }];
          },
        };
      },
    },
  };
}

describe("corpus refresh-status", () => {
  const argv = ["--tenant", REFRESH_TENANT, "--bucket", "reading-lite"];

  it("prints the cursor, checkpoints, verdict mix, and corpus counts, and only reads", async () => {
    const { deps, io, queries, transactions, r2Calls, opened } = refreshDeps({});
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], deps)).toBe(0);
    expect(transactions).toEqual([
      { readOnly: true },
      { readOnly: true },
      { readOnly: true },
      { readOnly: true },
    ]);
    expect(opened).toEqual([DATABASE_SECRET]);
    expect(r2Calls).toEqual([
      `get u/${REFRESH_TENANT}/index/refresh-cursor.json`,
      `list u/${REFRESH_TENANT}/index/refresh-cursor.json`,
    ]);
    expect(queries.map((sql) => sql.trim().split("\n")[0])).toEqual([
      "SELECT count(*)::int AS total,",
      "SELECT run_at, count(*)::int AS n, count(result_json)::int AS with_result",
      "SELECT reading_id, run_at, retry_at",
      "SELECT to_regclass('public.tension_refresh_jobs') IS NOT NULL AS present",
      "SELECT count(*)::int AS total,",
      "SELECT run_at, count(*)::int AS n, count(result_json)::int AS with_result",
      "SELECT coalesce(result_json->'judgement'->>'verdict', '(no result)') AS verdict,",
      "SELECT reading_a, reading_b, run_at, retry_at",
      "WITH ready AS (",
      "SELECT count(*)::int AS n",
      "SELECT source_id, target_id",
    ]);
    const report = JSON.parse(io.out.join("\n"));
    expect(report).toEqual({
      tenant_id: REFRESH_TENANT,
      bucket: "reading-lite",
      local: false,
      cursor: {
        key: `u/${REFRESH_TENANT}/index/refresh-cursor.json`,
        status: "ok",
        value: {
          version: 1,
          run_at: "2026-11-01T03:07:13.000Z",
          budget_at: "2026-11-01T03:07:13.000Z",
          rollover: null,
          token_present: true,
          phase: "idle until next Sunday",
          fields: { tensions_555: true, repairs_556: true },
          scan: { targets: 1, offset: 1, remaining: 0 },
          repairs: { candidates: 0, offset: 0, pending: 0, remaining: 0 },
          judges: { candidates: 1, offset: 1, limit: 100, dispatched: 1, pending: 0, remaining: 0 },
          tensions: {
            candidates: 0, offset: 0, limit: 100, dispatched: 0, pending: 0, remaining_unsent: 0,
          },
          object: { status: "ok", etag: "abc12345", last_modified: "2026-11-01T03:07:20.000Z" },
        },
      },
      checkpoints: {
        connection: {
          status: "ok",
          value: {
            counts: { total: 2, with_result: 1, no_result: 1, recent_retry: 0 },
            by_run_at: [{ run_at: "2026-11-01T03:07:13.000Z", n: 2, with_result: 1 }],
            uncertain: [{ reading_id: "rd_a", run_at: "2026-11-01T03:07:13.000Z", retry_at: null }],
          },
        },
        tension: {
          status: "ok",
          value: {
            counts: { total: 1, with_result: 1, no_result: 0, recent_retry: 0 },
            by_run_at: [{ run_at: "2026-11-01T03:07:13.000Z", n: 1, with_result: 1 }],
            verdicts: [{ verdict: "none", n: 1 }],
            uncertain: [],
          },
        },
      },
      corpus: {
        status: "ok",
        value: {
          tension_rows: 1,
          readings_with_tensions: 1,
          dangling: 1,
          one_sided: 0,
          dangling_judged_records: 0,
          dangling_sample: [{ source_id: "rd_a", target_id: "rd_missing" }],
        },
      },
    });
    expect(JSON.stringify(report)).not.toContain(CURSOR_TOKEN);
    expect(JSON.stringify(report)).not.toContain("super-secret-value");
    expect(JSON.stringify(report)).not.toContain("r2-secret-value-not-printed");

    const text = refreshDeps({});
    expect(await corpusRefreshStatusCommand.run(argv, text.deps)).toBe(0);
    expect(text.io.out.join("\n")).toBe([
      `tenant ${REFRESH_TENANT}`,
      "bucket reading-lite",
      "local false",
      `cursor ok key=u/${REFRESH_TENANT}/index/refresh-cursor.json phase=idle until next Sunday run_at=2026-11-01T03:07:13.000Z budget_at=2026-11-01T03:07:13.000Z scan=1/1 repairs=0/0 repair_pending=0 judges=1/1 dispatched=1/100 judge_pending=0 tensions=0/0 tension_dispatched=0/100 tension_pending=0 tensions_555=true repairs_556=true etag=abc12345 last_modified=2026-11-01T03:07:20.000Z`,
      "checkpoints.connection ok total=2 with_result=1 no_result=1 recent_retry=0",
      "checkpoints.connection run_at=2026-11-01T03:07:13.000Z n=2 with_result=1",
      "checkpoints.connection uncertain reading_id=rd_a run_at=2026-11-01T03:07:13.000Z retry_at=null",
      "checkpoints.tension ok total=1 with_result=1 no_result=0 recent_retry=0 verdicts=none=1",
      "checkpoints.tension run_at=2026-11-01T03:07:13.000Z n=1 with_result=1",
      "corpus ok tension_rows=1 readings_with_tensions=1 dangling=1 one_sided=0 dangling_judged_records=0",
      "corpus dangling source_id=rd_a target_id=rd_missing",
    ].join("\n"));
  });

  it("keeps a missing cursor and a zero corpus distinct, and reports an unreadable cursor without failing the counts", async () => {
    const missing = refreshDeps({ body: null });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], missing.deps)).toBe(0);
    const missingReport = JSON.parse(missing.io.out.join("\n"));
    expect(missingReport.cursor).toEqual({
      key: `u/${REFRESH_TENANT}/index/refresh-cursor.json`,
      status: "missing",
      reason: "object not found",
    });
    expect(missingReport.corpus.value.tension_rows).toBe(1);
    expect(missing.r2Calls).toEqual([`get u/${REFRESH_TENANT}/index/refresh-cursor.json`]);

    const zeros = refreshDeps({
      body: null,
      present: true,
    });
    zeros.deps.openSql = (): Sql => {
      const query: Sql["query"] = async <Row extends Record<string, unknown>>(text: string): Promise<Row[]> => {
        let rows: Record<string, unknown>[];
        if (text.includes("to_regclass")) rows = [{ present: true }];
        else if (text.includes("AS total")) rows = [{ total: 0, with_result: 0, no_result: 0, recent_retry: 0 }];
        else if (text.includes("tension_rows")) {
          rows = [{ tension_rows: 0, readings_with_tensions: 0, dangling: 0, one_sided: 0 }];
        } else if (text.includes("tensions_judged")) rows = [{ n: 0 }];
        else rows = [];
        return rows as Row[];
      };
      return {
        query,
        async execute() {
          throw new Error("refresh status refused a write");
        },
        async transaction(run, opts) {
          if (opts?.readOnly !== true) throw new Error("refresh status opened a writable transaction");
          return run({ query, execute: async () => { throw new Error("refresh status refused a write"); } });
        },
        async end() {},
      };
    };
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], zeros.deps)).toBe(0);
    const zeroReport = JSON.parse(zeros.io.out.join("\n"));
    expect(zeroReport.cursor.status).toBe("missing");
    expect(zeroReport.checkpoints.connection).toEqual({
      status: "ok",
      value: {
        counts: { total: 0, with_result: 0, no_result: 0, recent_retry: 0 },
        by_run_at: [],
        uncertain: [],
      },
    });
    expect(zeroReport.corpus.value).toEqual({
      tension_rows: 0,
      readings_with_tensions: 0,
      dangling: 0,
      one_sided: 0,
      dangling_judged_records: 0,
      dangling_sample: [],
    });

    const invalid = refreshDeps({ body: "not-json" });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], invalid.deps)).toBe(0);
    expect(JSON.parse(invalid.io.out.join("\n")).cursor).toEqual({
      key: `u/${REFRESH_TENANT}/index/refresh-cursor.json`,
      status: "invalid",
      reason: "cursor is not JSON",
    });

    const schema = refreshDeps({ body: JSON.stringify({ version: 2, token: CURSOR_TOKEN }) });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], schema.deps)).toBe(0);
    expect(JSON.parse(schema.io.out.join("\n")).cursor).toEqual({
      key: `u/${REFRESH_TENANT}/index/refresh-cursor.json`,
      status: "invalid",
      reason: "cursor does not match the refresh cursor schema",
    });
    expect(schema.io.out.join("\n")).not.toContain(CURSOR_TOKEN);
  });

  it("reports a pre-ship cursor as parsed with the new field groups absent", async () => {
    const body = JSON.parse(refreshCursor()) as Record<string, unknown>;
    delete body.tension_candidates;
    delete body.tension_offset;
    delete body.tension_pending;
    delete body.tension_dispatched;
    delete body.tension_limit;
    delete body.repair_candidates;
    delete body.repair_offset;
    delete body.repair_pending;
    const { deps, io } = refreshDeps({ body: JSON.stringify(body) });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], deps)).toBe(0);
    const cursor = JSON.parse(io.out.join("\n")).cursor.value;
    expect(cursor.fields).toEqual({ tensions_555: false, repairs_556: false });
    expect(cursor.phase).toBe("idle until next Sunday");
    expect(cursor.tensions.limit).toBeNull();
    expect(cursor.tensions.candidates).toBe(0);
  });

  it.each([
    ["sending connection judges", { pending: [refreshTarget()] }],
    ["scanning", { targets: [refreshTarget(), refreshTarget("rd_b")], scan_offset: 0, candidates: [], judge_offset: 0, dispatched: 0 }],
    ["reserving repairs", { repair_candidates: [{ a: "rd_a", b: "rd_b" }], repair_offset: 0 }],
  ])("names the cursor phase %s", async (phase, extra) => {
    const { deps, io } = refreshDeps({ body: refreshCursor(extra) });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], deps)).toBe(0);
    expect(JSON.parse(io.out.join("\n")).cursor.value.phase).toBe(phase);
  });

  it("rejects global scope, a mismatched database, and an unknown bucket before any read", async () => {
    const opened: string[] = [];
    const io = captureIo();
    const depsFor = () => ({
      io: io.io,
      env: { PRODUCTION_DATABASE_URL: DATABASE_SECRET, STAGING_DATABASE_URL: "postgres://staging:staging-secret@db.example/staging" },
      loadVars: () => ({}),
      openSql: (url: string) => {
        opened.push(url);
        throw new Error("opened");
      },
      openR2: () => {
        opened.push("r2");
        throw new Error("opened");
      },
    });
    expect(await runCli(["corpus", "refresh-status", "--tenant", "global"], { io: io.io, depsFor })).toBe(2);
    expect(io.err.join("\n")).toContain("--tenant global addresses the pre-tenant R2 layout");
    expect(opened).toEqual([]);

    const mismatch = captureIo();
    expect(await runCli(
      ["corpus", "refresh-status", "--tenant", REFRESH_TENANT, "--database-url-env", "STAGING_DATABASE_URL"],
      { io: mismatch.io, depsFor: () => depsFor() },
    )).toBe(2);
    expect(mismatch.err.join("\n")).toContain("names the staging database");
    expect(mismatch.err.join("\n")).not.toContain("staging-secret");
    expect(opened).toEqual([]);

    const bucket = captureIo();
    expect(await runCli(
      ["corpus", "refresh-status", "--tenant", REFRESH_TENANT, "--bucket", "not-a-bucket"],
      { io: bucket.io, depsFor: () => depsFor() },
    )).toBe(2);
    expect(bucket.err.join("\n")).toContain("no database is mapped to bucket 'not-a-bucket'");

    const local = captureIo();
    expect(await runCli(
      ["corpus", "refresh-status", "--tenant", REFRESH_TENANT, "--local", "--database-url-env", "PRODUCTION_DATABASE_URL"],
      { io: local.io, depsFor: () => depsFor() },
    )).toBe(2);
    expect(local.err.join("\n")).toContain("--local must never reach");
    expect(opened).toEqual([]);
  });

  it("reports an unset database and a failed read without printing secrets, and a missing tension table without zeroing it", async () => {
    const unset = refreshDeps({ env: {} });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], unset.deps)).toBe(1);
    const unsetReport = JSON.parse(unset.io.out.join("\n"));
    expect(unsetReport.cursor.status).toBe("ok");
    expect(unsetReport.checkpoints.connection.status).toBe("unavailable");
    expect(unsetReport.checkpoints.tension.status).toBe("unavailable");
    expect(unsetReport.corpus.status).toBe("unavailable");
    expect(unsetReport.checkpoints.connection.reason).toContain("PRODUCTION_DATABASE_URL");
    expect(unset.opened).toEqual([]);
    expect(unset.io.out.join("\n")).not.toContain("r2-secret-value-not-printed");

    const failed = refreshDeps({ failQuery: true });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], failed.deps)).toBe(1);
    const failedReport = JSON.parse(failed.io.out.join("\n"));
    expect(failedReport.cursor.status).toBe("ok");
    expect(failedReport.checkpoints.connection.status).toBe("failed");
    expect(failedReport.checkpoints.tension.status).toBe("failed");
    expect(failedReport.corpus.status).toBe("failed");
    const failedText = failed.io.out.join("\n");
    expect(failedText).not.toContain("super-secret-value");
    expect(failedText).not.toContain("postgres://");
    expect(failedReport.checkpoints.connection.reason).toContain("[redacted]");

    const r2 = refreshDeps({
      r2Error: new Error(`R2 GET failed ${DATABASE_SECRET}`),
    });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], r2.deps)).toBe(1);
    const r2Report = JSON.parse(r2.io.out.join("\n"));
    expect(r2Report.cursor.status).toBe("unavailable");
    expect(r2Report.checkpoints.connection.status).toBe("ok");
    expect(r2.io.out.join("\n")).not.toContain("super-secret-value");

    const table = refreshDeps({ present: false });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], table.deps)).toBe(0);
    const tableReport = JSON.parse(table.io.out.join("\n"));
    expect(tableReport.checkpoints.connection.status).toBe("ok");
    expect(tableReport.checkpoints.tension).toEqual({
      status: "missing",
      reason: "tension_refresh_jobs is not installed",
    });
    expect(tableReport.corpus.status).toBe("ok");
    expect(table.queries.some((sql) => sql.includes("FROM tension_refresh_jobs"))).toBe(false);
  });

  it("uses the unprefixed cursor key and the local database for --local", async () => {
    const { deps, io, r2Calls, opened } = refreshDeps({ env: {} });
    expect(await corpusRefreshStatusCommand.run([...argv, "--local", "--json"], deps)).toBe(0);
    expect(r2Calls[0]).toBe("get index/refresh-cursor.json");
    expect(opened).toEqual([LOCAL_DATABASE_URL]);
    const report = JSON.parse(io.out.join("\n"));
    expect(report.local).toBe(true);
    expect(report.cursor.key).toBe("index/refresh-cursor.json");
    expect(io.out.join("\n")).not.toContain("reading_lite:reading_lite");
    expect(io.out.join("\n")).not.toContain("127.0.0.1");
  });

  it("keeps a failed connection read from aborting the tension and corpus reads", async () => {
    const { deps, io, transactions } = refreshDeps({
      failIf: (text) => text.includes("FROM relationship_refresh_jobs"),
    });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], deps)).toBe(1);
    const report = JSON.parse(io.out.join("\n"));
    expect(report.checkpoints.connection.status).toBe("failed");
    expect(report.checkpoints.tension.status).toBe("ok");
    expect(report.corpus.status).toBe("ok");
    expect(transactions).toEqual([
      { readOnly: true },
      { readOnly: true },
      { readOnly: true },
      { readOnly: true },
    ]);
  });

  it("exits 1 when cursor metadata cannot be read, and keeps a missing or invalid cursor at exit 0", async () => {
    const listed = refreshDeps({ listError: new Error(`list failed ${DATABASE_SECRET}`) });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], listed.deps)).toBe(1);
    const listedReport = JSON.parse(listed.io.out.join("\n"));
    expect(listedReport.cursor.status).toBe("ok");
    expect(listedReport.cursor.value.phase).toBe("idle until next Sunday");
    expect(listedReport.cursor.value.object.status).toBe("unavailable");
    expect(listedReport.cursor.value.object.reason).toContain("[redacted]");
    expect(listedReport.checkpoints.connection.status).toBe("ok");
    expect(listed.io.out.join("\n")).not.toContain("super-secret-value");

    const missed = refreshDeps({ listMiss: true });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], missed.deps)).toBe(1);
    expect(JSON.parse(missed.io.out.join("\n")).cursor.value.object).toEqual({
      status: "unavailable",
      reason: "object metadata was not listed",
    });

    const missing = refreshDeps({ body: null });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], missing.deps)).toBe(0);
    expect(JSON.parse(missing.io.out.join("\n")).cursor.status).toBe("missing");

    const invalid = refreshDeps({ body: "not-json" });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], invalid.deps)).toBe(0);
    expect(JSON.parse(invalid.io.out.join("\n")).cursor.status).toBe("invalid");
  });

  it("opens PostgreSQL with BEGIN READ ONLY", async () => {
    const sent: string[] = [];
    const query = vi.spyOn(pg.Client.prototype, "query").mockImplementation(async (text: unknown) => {
      sent.push(typeof text === "string" ? text : String(text));
      return { rows: [], rowCount: 0 } as never;
    });
    const connect = vi.spyOn(pg.Client.prototype, "connect").mockResolvedValue();
    const end = vi.spyOn(pg.Client.prototype, "end").mockResolvedValue();
    try {
      const sql = sqlFromConnectionString("postgres://reading_lite:reading_lite@127.0.0.1:1/reading_lite");
      await sql.transaction(async (tx) => {
        await tx.query("WITH written AS (DELETE FROM relationship_refresh_jobs RETURNING reading_id) SELECT reading_id FROM written");
      }, { readOnly: true });
      await sql.end();
    } finally {
      query.mockRestore();
      connect.mockRestore();
      end.mockRestore();
    }
    expect(sent).toEqual([
      "BEGIN READ ONLY",
      "WITH written AS (DELETE FROM relationship_refresh_jobs RETURNING reading_id) SELECT reading_id FROM written",
      "COMMIT",
    ]);
  });

  it("bounds the default PostgreSQL client and leaves the unbounded opener unchanged", async () => {
    const seen: pg.ClientConfig[] = [];
    const spy = vi.spyOn(pg, "Client").mockImplementation(function (this: pg.Client, config?: string | pg.ClientConfig) {
      const record = typeof config === "string" ? { connectionString: config } : (config ?? {});
      seen.push(record);
      return {
        connect: () => Promise.resolve(),
        query: async () => ({ rows: [], rowCount: 0 }),
        end: () => Promise.resolve(),
      } as unknown as pg.Client;
    });
    try {
      const deps = corpusRefreshStatusCommand.defaultDeps!(captureIo().io);
      const bounded = deps.openSql("postgres://reading_lite:reading_lite@127.0.0.1:1/reading_lite", 1500);
      await bounded.query("select 1");
      await bounded.end();
      const unbounded = sqlFromConnectionString("postgres://reading_lite:reading_lite@127.0.0.1:1/reading_lite");
      await unbounded.end();
    } finally {
      spy.mockRestore();
    }
    expect(seen[0]?.connectionTimeoutMillis).toBe(1500);
    expect(seen[0]?.query_timeout).toBe(1500);
    expect(seen[1]?.connectionTimeoutMillis).toBeUndefined();
    expect(seen[1]?.query_timeout).toBeUndefined();
  });

  it("prints the cursor when a PostgreSQL section times out and still reads the others", async () => {
    const { deps, io, opened } = refreshDeps({});
    deps.openSql = (url) => {
      opened.push(url);
      const query: Sql["query"] = async (text: string) => {
        if (String(text).includes("relationship_refresh_jobs")) await new Promise(() => undefined);
        if (String(text).includes("to_regclass")) return [{ present: true }] as never;
        if (String(text).includes("AS total")) return [{ total: 0, with_result: 0, no_result: 0, recent_retry: 0 }] as never;
        if (String(text).includes("tension_rows")) {
          return [{ tension_rows: 0, readings_with_tensions: 0, dangling: 0, one_sided: 0 }] as never;
        }
        if (String(text).includes("tensions_judged")) return [{ n: 0 }] as never;
        return [] as never;
      };
      return {
        query,
        async execute() {
          throw new Error("refresh status refused a write");
        },
        async transaction(run, opts) {
          if (opts?.readOnly !== true) throw new Error("refresh status opened a writable transaction");
          return run({ query, execute: async () => { throw new Error("refresh status refused a write"); } });
        },
        async end() {},
      };
    };
    expect(await corpusRefreshStatusCommand.run(
      [...argv, "--json", "--section-timeout-ms", "50"],
      deps,
    )).toBe(1);
    const report = JSON.parse(io.out.join("\n"));
    expect(report.cursor.status).toBe("ok");
    expect(report.cursor.value.phase).toBe("idle until next Sunday");
    expect(report.checkpoints.connection).toEqual({ status: "failed", reason: POSTGRES_READ_TIMED_OUT });
    expect(report.checkpoints.tension.status).toBe("ok");
    expect(report.corpus.status).toBe("ok");
    expect(io.out.join("\n")).not.toContain("super-secret-value");
  }, 3000);

  it("prints the cursor when closing PostgreSQL does not return", async () => {
    const { deps, io } = refreshDeps({});
    const original = deps.openSql;
    deps.openSql = (url, timeoutMs) => {
      const sql = original(url, timeoutMs);
      return { ...sql, end: () => new Promise(() => undefined) };
    };
    expect(await corpusRefreshStatusCommand.run(
      [...argv, "--json", "--section-timeout-ms", "50"],
      deps,
    )).toBe(0);
    const report = JSON.parse(io.out.join("\n"));
    expect(report.cursor.status).toBe("ok");
    expect(report.checkpoints.connection.status).toBe("ok");
    expect(report.corpus.value.tension_rows).toBe(1);
  }, 3000);
});

describe("corpus refresh-status https", () => {
  const argv = ["--tenant", REFRESH_TENANT, "--bucket", "reading-lite", "--transport", "https"];

  it("sends one read-only HTTPS batch with bound parameters and parsed rows", async () => {
    const calls: Array<{ body: { queries: Array<{ query: string; params: unknown[] }> }; readOnly: string | null; signal: AbortSignal | undefined }> = [];
    const previous = neonConfig.fetchFunction;
    neonConfig.fetchFunction = async (_url: unknown, init?: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal }) => {
      const headers = init?.headers ?? {};
      calls.push({
        body: JSON.parse(String(init?.body)) as { queries: Array<{ query: string; params: unknown[] }> },
        readOnly: headers["Neon-Batch-Read-Only"] ?? null,
        signal: init?.signal,
      });
      const queries = (JSON.parse(String(init?.body)) as { queries: unknown[] }).queries;
      return new Response(JSON.stringify({
        results: queries.map(() => ({
          command: "SELECT",
          rowCount: 1,
          fields: [
            { name: "n", dataTypeID: 20 },
            { name: "run_at", dataTypeID: 1184 },
            { name: "day", dataTypeID: 1082 },
          ],
          rows: [["2", "2026-11-01 03:07:13.123+00", "2026-11-01"]],
        })),
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
      const text = "SELECT count(*)::int AS n FROM relationship_refresh_jobs WHERE tenant_id = $1";
      const write = "WITH written AS (DELETE FROM relationship_refresh_jobs RETURNING reading_id) SELECT reading_id FROM written";
      const rows = await neonHttpsSession(DATABASE_SECRET).readOnly([
        { text, values: [REFRESH_TENANT] },
        { text: write, values: [] },
      ], 1000);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.readOnly).toBe("true");
      expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
      expect(calls[0]?.body.queries).toEqual([
        { query: text, params: [REFRESH_TENANT] },
        { query: write, params: [] },
      ]);
      expect(rows).toEqual([
        [{ n: 2, run_at: "2026-11-01T03:07:13.123Z", day: "2026-11-01" }],
        [{ n: 2, run_at: "2026-11-01T03:07:13.123Z", day: "2026-11-01" }],
      ]);
      expect(JSON.stringify(calls)).not.toContain("super-secret-value");
    } finally {
      neonConfig.fetchFunction = previous;
    }
  });

  it("replaces a timed-out HTTPS read with a reason that omits the connection string", async () => {
    const previous = neonConfig.fetchFunction;
    neonConfig.fetchFunction = (_url: unknown, init?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(Object.assign(new Error(`aborted ${DATABASE_SECRET}`), { name: "TimeoutError" }));
      });
    });
    try {
      await expect(neonHttpsSession(DATABASE_SECRET).readOnly([
        { text: "SELECT 1", values: [REFRESH_TENANT] },
      ], 50)).rejects.toThrow(POSTGRES_READ_TIMED_OUT);
    } finally {
      neonConfig.fetchFunction = previous;
    }
  });

  it("drops the connection string from an HTTPS driver error", async () => {
    const previous = neonConfig.fetchFunction;
    neonConfig.fetchFunction = async () => {
      throw new Error(`connect failed ${DATABASE_SECRET}`);
    };
    const error = await neonHttpsSession(DATABASE_SECRET).readOnly([
      { text: "SELECT 1", values: [] },
    ], 1000).then(() => undefined, (caught: unknown) => caught);
    neonConfig.fetchFunction = previous;
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain("[redacted]");
    expect(message).not.toContain("super-secret-value");
    expect(message).not.toContain("postgres://");
  });

  it("redacts a password that is not valid percent-encoding", async () => {
    const url = "postgres://reading:super%secret@db.example/reading_lite";
    const previous = neonConfig.fetchFunction;
    neonConfig.fetchFunction = async () => {
      throw new Error(`connect failed ${url}`);
    };
    const error = await neonHttpsSession(url).readOnly([
      { text: "SELECT 1", values: [] },
    ], 1000).then(() => undefined, (caught: unknown) => caught);
    neonConfig.fetchFunction = previous;
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain("[redacted]");
    expect(message).not.toContain("super%secret");
    expect(message).not.toContain("postgres://");
  });

  it("reports https sections, keeps a timed-out section from dropping the cursor, and redacts driver errors", async () => {
    const statements: SqlStatement[] = [];
    const base = refreshDeps({});
    base.deps.openSql = () => {
      throw new Error("postgres transport opened on the https path");
    };
    base.deps.openHttps = () => ({
      async readOnly(batch) {
        statements.push(...batch);
        if (batch.some((statement) => statement.text.includes("relationship_refresh_jobs"))) {
          await new Promise(() => undefined);
        }
        return batch.map((statement) => {
          const text = statement.text;
          expect(text.includes(REFRESH_TENANT)).toBe(false);
          if (statement.values.length > 0) expect(statement.values).toEqual([REFRESH_TENANT]);
          if (text.includes("to_regclass")) return [{ present: true }];
          if (text.includes("AS total")) return [{ total: 0, with_result: 0, no_result: 0, recent_retry: 0 }];
          if (text.includes("GROUP BY")) return [];
          if (text.includes("AS verdict")) return [{ verdict: "none", n: 1 }];
          if (text.includes("tension_rows")) {
            return [{ tension_rows: 0, readings_with_tensions: 0, dangling: 0, one_sided: 0 }];
          }
          if (text.includes("tensions_judged")) return [{ n: 0 }];
          return [];
        });
      },
    });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json", "--section-timeout-ms", "50"], base.deps)).toBe(1);
    const report = JSON.parse(base.io.out.join("\n"));
    expect(report.cursor.status).toBe("ok");
    expect(report.cursor.value.phase).toBe("idle until next Sunday");
    expect(report.checkpoints.connection).toEqual({ status: "failed", reason: POSTGRES_READ_TIMED_OUT });
    expect(report.checkpoints.tension.status).toBe("ok");
    expect(report.checkpoints.tension.value.counts.total).toBe(0);
    expect(report.corpus.status).toBe("ok");
    expect(report.corpus.value.tension_rows).toBe(0);
    expect(base.opened).toEqual([]);
    expect(statements.some((statement) => statement.text.includes("tenant_id = $1"))).toBe(true);

    const leaked = refreshDeps({});
    leaked.deps.openSql = () => {
      throw new Error("postgres transport opened on the https path");
    };
    leaked.deps.openHttps = () => ({
      async readOnly() {
        throw new Error(`connect failed ${DATABASE_SECRET}`);
      },
    });
    expect(await corpusRefreshStatusCommand.run([...argv, "--json"], leaked.deps)).toBe(1);
    const leakedReport = JSON.parse(leaked.io.out.join("\n"));
    expect(leakedReport.cursor.status).toBe("ok");
    expect(leakedReport.checkpoints.connection.status).toBe("failed");
    expect(leakedReport.checkpoints.tension.status).toBe("failed");
    expect(leakedReport.corpus.status).toBe("failed");
    expect(leaked.io.out.join("\n")).not.toContain("super-secret-value");
    expect(leaked.io.out.join("\n")).not.toContain("postgres://");
    expect(leakedReport.checkpoints.connection.reason).toContain("[redacted]");
  }, 3000);

  it("rejects https with --local, a foreign database, and an unknown transport before any read", async () => {
    const opened: string[] = [];
    const depsFor = () => ({
      io: captureIo().io,
      env: {
        PRODUCTION_DATABASE_URL: DATABASE_SECRET,
        STAGING_DATABASE_URL: "postgres://staging:staging-secret@db.example/staging",
      },
      loadVars: () => ({}),
      openSql: (url: string) => {
        opened.push(url);
        throw new Error("opened");
      },
      openHttps: (url: string) => {
        opened.push(url);
        throw new Error("opened");
      },
      openR2: () => {
        opened.push("r2");
        throw new Error("opened");
      },
    });
    const local = captureIo();
    expect(await runCli(
      ["corpus", "refresh-status", "--tenant", REFRESH_TENANT, "--local", "--transport", "https"],
      { io: local.io, depsFor: () => ({ ...depsFor(), io: local.io }) },
    )).toBe(2);
    expect(local.err.join("\n")).toContain("--local uses this checkout's PostgreSQL");
    expect(opened).toEqual([]);

    const mismatch = captureIo();
    expect(await runCli(
      ["corpus", "refresh-status", "--tenant", REFRESH_TENANT, "--transport", "https", "--database-url-env", "STAGING_DATABASE_URL"],
      { io: mismatch.io, depsFor: () => ({ ...depsFor(), io: mismatch.io }) },
    )).toBe(2);
    expect(mismatch.err.join("\n")).toContain("names the staging database");
    expect(mismatch.err.join("\n")).not.toContain("staging-secret");
    expect(opened).toEqual([]);

    const transport = captureIo();
    expect(await runCli(
      ["corpus", "refresh-status", "--tenant", REFRESH_TENANT, "--transport", "websocket"],
      { io: transport.io, depsFor: () => ({ ...depsFor(), io: transport.io }) },
    )).toBe(2);
    expect(transport.err.join("\n")).toContain("--transport must be postgres or https");
    expect(opened).toEqual([]);

    const timeout = captureIo();
    expect(await runCli(
      ["corpus", "refresh-status", "--tenant", REFRESH_TENANT, "--section-timeout-ms", "0"],
      { io: timeout.io, depsFor: () => ({ ...depsFor(), io: timeout.io }) },
    )).toBe(2);
    expect(timeout.err.join("\n")).toContain("--section-timeout-ms must be a positive integer");
    expect(opened).toEqual([]);
  });
});

// Goal: a plan-first, idempotent re-embed that adds the target model's vectors
// beside the existing ones, paid through the operator's spend caps.
describe("corpus reembed", () => {
  const sql = useRolledBackSql();
  const TENANT = "usr_33333333-3333-4333-8333-333333333333";

  async function seed(id: string, input: { status?: "failed"; ownsUrl?: boolean; vectors?: string[] }) {
    const manifest = ManifestSchema.parse({
      id,
      url: `https://reembed.example/${id}`,
      url_hash: await sha256Hex(`https://reembed.example/${id}`),
      status: input.status ?? "ready",
      tldr: `Summary of ${id}.`,
      content_type: "text/html",
      content_status: "captured",
      content_bytes: 0,
      content_sha256: "0".repeat(64),
      created_at: "2026-04-26T20:00:00.000Z",
      updated_at: "2026-04-26T20:00:00.000Z",
    });
    await writeReadingRows(sql(), manifestToRows(manifest, { tenantId: TENANT, keyPrefix: `readings/${id}`, ownsUrl: input.ownsUrl ?? true }));
    for (const model of input.vectors ?? []) {
      await sql().query(
        "INSERT INTO reading_embeddings (tenant_id, reading_id, model, embedding) VALUES ($1, $2, $3, $4::vector)",
        [TENANT, id, model, vectorLiteral(new Array(embeddingModel(model).dimensions).fill(0.1))],
      );
    }
  }

  it("plans without paying, adds only the missing vectors, and a rerun embeds nothing", async () => {
    await seed("rd_old", {});
    await seed("rd_done", { vectors: [WORKERS_AI_EMBEDDING_MODEL] });
    await seed("rd_duplicate", { ownsUrl: false });
    await seed("rd_failed", { status: "failed" });
    const inputs: unknown[] = [];
    const authority = batchSpendAuthority();
    const { io, out } = captureIo();
    const deps: CorpusReembedDeps = {
      io,
      env: { STAGING_DATABASE_URL: "postgres://unused.invalid/db" },
      openSql: () => sql(),
      openAi: async () => ({
        ai: {
          run: async (_model, input) => {
            inputs.push(input);
            const texts = input.documents as string[];
            return { data: texts.map(() => new Array(1024).fill(0.2)) };
          },
        },
        dispose: async () => {},
      }),
      openSpend: async () => ({ rpc: authority.rpc, dispose: async () => {} }),
      fetch: async () => { throw new Error("a Workers AI re-embed made an HTTP request"); },
      now: () => Date.parse("2026-04-26T20:00:00.000Z"),
    };
    const run = async (...flags: string[]) => {
      out.length = 0;
      const argv = ["--tenant", TENANT, "--bucket", "reading-lite-staging", ...flags];
      expect(await corpusReembedCommand.run(argv, deps)).toBe(0);
      return JSON.parse(out.join("")) as Record<string, unknown>;
    };

    expect(await run()).toMatchObject({ executed: false, missing: 1, embedded: 0 });
    expect([inputs, authority.kinds()]).toEqual([[], []]);

    expect(await run("--execute")).toMatchObject({ missing: 1, embedded: 1, changed: 0 });
    expect(inputs).toEqual([{ documents: ["Summary of rd_old."] }]);
    expect(authority.kinds()).toEqual(["reserve_spend", "mark_spend_dispatched", "settle_spend"]);
    expect(await sql().query(
      "SELECT reading_id, model FROM reading_embeddings WHERE tenant_id = $1 ORDER BY reading_id, model",
      [TENANT],
    )).toEqual([
      { reading_id: "rd_done", model: WORKERS_AI_EMBEDDING_MODEL },
      { reading_id: "rd_old", model: WORKERS_AI_EMBEDDING_MODEL },
    ]);

    expect(await run("--execute")).toMatchObject({ missing: 0, embedded: 0 });
    expect(inputs).toHaveLength(1);
  });
});

// The eval kept its own copy of OpenAI's prices, which missed a price cut and
// reported Luna at five times its cost. Intent: an OpenAI candidate costs the
// same in the eval report as the spend guard settles for the same response.
describe("eval summarizer", () => {
  const article = EVALUATION_CASES[0]!.input;
  const longArticle = { ...article, extractedText: article.extractedText.repeat(400) };
  const openaiModels = [
    ...new Set(EVALUATION_CANDIDATES.filter((item) => item.provider === "openai").map((item) => item.model)),
  ];

  it.each(openaiModels.flatMap((model) => [
    { model, tier: "standard", input: article, inputTokens: 1_800 },
    { model, tier: "long-context", input: longArticle, inputTokens: 300_000 },
  ]))("prices $model at the $tier rate the spend guard settles", async ({ model, input, inputTokens }) => {
    const quote = await quotePaidRequest("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildSummarizeRequestBody(input, model, "low")),
    });
    const settledMicrodollars = actualPaidCost(quote!, {
      model,
      usage: {
        input_tokens: inputTokens,
        output_tokens: 600,
        input_tokens_details: { cached_tokens: 400, cache_write_tokens: 200 },
      },
    });

    const reported = estimateCostUsd({
      provider: "openai",
      model,
      input_tokens: inputTokens,
      output_tokens: 600,
      reasoning_tokens: 200,
      cached_input_tokens: 400,
      cache_write_tokens: 200,
    });
    expect(settledMicrodollars).toBeGreaterThan(0);
    expect(reported.synchronous).toBeCloseTo(settledMicrodollars! / 1_000_000, 8);
  });
});

describe("committed app fixtures", () => {
  // Both files are generated from test/fixtures/local-seed.ts; this is their
  // drift guard. Edit the seed, run the regenerate command, commit all three.
  it("match their projection of the local fixture pack", () => {
    const generated = [
      [APP_FIXTURE_PACK_PATH, serializeAppFixturePack(buildAppFixturePack())],
      [APP_SAMPLE_LIBRARY_PATH, serializeAppSampleLibrary(buildAppSampleLibrary())],
    ] as const;
    for (const [file, expected] of generated) {
      const committed = readFileSync(path.join(repoRoot, file), "utf8");
      expect(committed, `stale ${file}; run \`${APP_FIXTURE_PACK_COMMAND}\``).toBe(expected);
    }
  });
});

// Intent (REL-95, record-operator-tokens): operator commands' model calls land
// in the billing tenant's model_calls ledger, a plan writes nothing, and a
// batch resume records each downloaded result once.
describe("operator model call records", () => {
  const sql = useRolledBackSql();
  const BILLING = "usr_44444444-4444-4444-8444-444444444444";

  async function seedBillingTenant() {
    await sql().query(
      `INSERT INTO users (id, email_canonical, email_display, status, email_verified_at, created_at, updated_at)
       VALUES ($1, $2, $2, 'active', now(), now(), now())`,
      [BILLING, `${BILLING}@test.example`],
    );
  }
  const rows = () => sql().query(
    `SELECT id, step, attempt_id, reading_id, provider, model, payer, input_tokens, cached_input_tokens,
            cache_write_tokens, output_tokens, charged_microdollars
       FROM model_calls WHERE tenant_id = $1 ORDER BY id`,
    [BILLING],
  );

  it("records an executed command's Workers AI call, billed to --billing-tenant, and a plan records nothing", async () => {
    await seedBillingTenant();
    const TENANT = "usr_33333333-3333-4333-8333-333333333333";
    const manifest = ManifestSchema.parse({
      id: "rd_rec", url: "https://rec.example/rd_rec", url_hash: await sha256Hex("https://rec.example/rd_rec"),
      status: "ready", tldr: "Summary of rd_rec.", content_type: "text/html", content_status: "captured",
      content_bytes: 0, content_sha256: "0".repeat(64),
      created_at: "2026-04-26T20:00:00.000Z", updated_at: "2026-04-26T20:00:00.000Z",
    });
    await writeReadingRows(sql(), manifestToRows(manifest, { tenantId: TENANT, keyPrefix: "readings/rd_rec", ownsUrl: true }));
    const authority = batchSpendAuthority();
    const { io, out } = captureIo();
    const deps: CorpusReembedDeps = {
      io,
      env: { STAGING_DATABASE_URL: "postgres://unused.invalid/db" },
      openSql: () => sql(),
      openAi: async () => ({
        ai: { run: async (_model, input) => ({ data: (input.documents as string[]).map(() => new Array(1024).fill(0.2)) }) },
        dispose: async () => {},
      }),
      openSpend: async () => ({ rpc: authority.rpc, dispose: async () => {} }),
      fetch: async () => { throw new Error("a Workers AI re-embed made an HTTP request"); },
      now: () => Date.parse("2026-04-26T20:00:00.000Z"),
    };
    const argv = ["--tenant", TENANT, "--billing-tenant", BILLING, "--bucket", "reading-lite-staging"];

    expect(await corpusReembedCommand.run(argv, deps)).toBe(0);
    expect(await rows()).toEqual([]);

    expect(await corpusReembedCommand.run([...argv, "--execute"], deps)).toBe(0);
    expect(out.length).toBeGreaterThan(0);
    expect(await rows()).toMatchObject([{
      step: "operator", attempt_id: "operator:corpus-reembed", reading_id: null, payer: "operator",
      provider: "workers_ai", input_tokens: null,
    }]);
  });

  it("records a provider reply's tokens and charge for the command that paid for it", async () => {
    await seedBillingTenant();
    const model = EVALUATION_CANDIDATES.find((item) => item.provider === "openai")!.model;
    const authority = batchSpendAuthority();
    const reply = { model, usage: { input_tokens: 1_800, output_tokens: 600, input_tokens_details: { cached_tokens: 400, cache_write_tokens: 200 } } };
    await withOperatorPaidFetch(
      {
        openSpend: async () => ({ rpc: authority.rpc, dispose: async () => {} }),
        openSql: () => sql(),
        env: { STAGING_DATABASE_URL: "postgres://unused.invalid/db" },
        fetch: async () => Response.json(reply),
        now: () => Date.parse("2026-04-26T20:00:00.000Z"),
      },
      { env: "staging", billingTenant: BILLING, command: "eval-summarizer" },
      (paidFetch) => paidFetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildSummarizeRequestBody(EVALUATION_CASES[0]!.input, model, "low")),
      }),
    );

    expect(await rows()).toMatchObject([{
      step: "operator", attempt_id: "operator:eval-summarizer", provider: "openai", model, payer: "operator",
      input_tokens: 1_800, cached_input_tokens: 400, cache_write_tokens: 200, output_tokens: 600,
    }]);
  });

  it("records each batch result once, however many times the batch is resumed", async () => {
    await seedBillingTenant();
    const h = harness({ rd_a: manifest("rd_a"), rd_b: manifest("rd_b") });
    h.deps.spend = {
      ...h.deps.spend,
      tenantId: BILLING,
      attemptId: "operator:corpus-recover",
      recordCall: (call) => pgModelCallStoreFor(sql(), { tenantId: parseTenantId(BILLING)! }).record(call),
    };
    await expect(
      runBatch([row("rd_a"), row("rd_b")], { ...h.deps, poll: { intervalMs: 1, maxPolls: 0 } }),
    ).rejects.toThrow(/did not end/);
    const submitted = h.getSidecar()!;
    expect(await rows()).toEqual([]);

    for (let resume = 0; resume < 2; resume++) {
      h.deps.loadSidecar = vi.fn(async () => submitted);
      await runBatch([row("rd_a"), row("rd_b")], h.deps);
    }

    const ids = submitted.targets.map((target) => `${submitted.spend!.opId}:${target.customId}`).sort();
    expect((await rows()).map((r) => r.id)).toEqual(ids);
    expect(await rows()).toMatchObject([
      { step: "operator", attempt_id: "operator:corpus-recover", provider: "anthropic", input_tokens: 5, output_tokens: 2 },
      { step: "operator", attempt_id: "operator:corpus-recover", provider: "anthropic", input_tokens: 5, output_tokens: 2 },
    ]);
    expect(new Set((await rows()).map((r) => r.reading_id))).toEqual(new Set(["rd_a", "rd_b"]));
  });
});
