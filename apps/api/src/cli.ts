import { cp, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { downloadBackup, fingerprint, listBackups, requestBackup, restoreBackup, runBackup, loadAppPackage, getInstallStore, getSetupStatus, issueSetupToken, rotateKeys, verifyKeys } from "@shopkit/core";
import { runMigrations } from "@shopkit/db";
import { loadConfig } from "./config.js";
import { buildDeps } from "./deps.js";
import { createLogger } from "./logger.js";

/**
 * `pnpm shopkit <command>` (or `node dist/cli.js <command>` in the api container):
 *   db:migrate              apply forward-only migrations
 *   keys:verify             decrypt every stored secret with the loaded keyring
 *   keys:rotate --to <v>    re-wrap every DEK with master key version <v>
 *   setup:token             issue a new setup token while setup is still required
 *   search:reindex          rebuild the Meilisearch index (when MEILISEARCH_URL is set)
 *   apps:add <folder>       copy an app package into the apps folder (then restart api + worker)
 *   backup:create           take a backup now (pg_dump + media manifest) into the storage provider
 *   backup:list             list backups
 *   backup:download <id> <folder>   copy a backup's files to a local folder
 *   backup:restore <folder> --yes   restore a downloaded backup into this install (replaces all data)
 *   backup:fingerprint      print the data fingerprint (compare before/after a restore)
 */
const USAGE = "usage: shopkit <db:migrate | keys:verify | keys:rotate --to <version> | setup:token | search:reindex | apps:add <folder> | backup:create | backup:list | backup:download <id> <folder> | backup:restore <folder> --yes | backup:fingerprint>";

export async function main(argv: string[], out: (line: string) => void = (l) => process.stdout.write(`${l}\n`)): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "db:migrate") {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    await runMigrations(url);
    out("migrations applied");
    return 0;
  }
  if (command === "apps:add") {
    const from = rest[0];
    if (!from) {
      out(USAGE);
      return 2;
    }
    const config = loadConfig();
    const app = await loadAppPackage(resolve(from));
    const dest = join(config.SHOPKIT_APPS_DIR ?? join(config.SHOPKIT_DATA_DIR, "apps"), app.manifest.id);
    await mkdir(dirname(dest), { recursive: true });
    await cp(resolve(from), dest, { recursive: true, force: true, filter: (src) => !src.includes("/node_modules/") && !src.includes("/.git/") });
    out(`added ${app.manifest.name} ${app.manifest.version} to ${dest}; restart api and worker, then install it in Admin → Settings → Apps`);
    return 0;
  }
  if (!command || !["keys:verify", "keys:rotate", "setup:token", "search:reindex", "backup:create", "backup:list", "backup:download", "backup:restore", "backup:fingerprint"].includes(command)) {
    out(USAGE);
    return 2;
  }
  const config = loadConfig();
  const deps = buildDeps(config, createLogger({ LOG_LEVEL: "warn" }));
  try {
    if (command === "keys:verify") {
      const { checked, failed } = await verifyKeys(deps);
      out(`checked ${checked} secret(s), ${failed.length} failed`);
      for (const f of failed) out(`  FAILED ${f.table} ${f.id} (key version ${f.keyVersion})`);
      return failed.length ? 1 : 0;
    }
    if (command === "keys:rotate") {
      const idx = rest.indexOf("--to");
      const to = Number(rest[idx + 1]);
      if (idx === -1 || !Number.isInteger(to) || to < 1) {
        out(USAGE);
        return 2;
      }
      const result = await rotateKeys(deps, to);
      out(`re-wrapped ${result.credentials} credential(s), ${result.totp} TOTP secret(s) and ${result.other} webhook/app secret(s) to key version ${to}`);
      out(`set SHOPKIT_MASTER_KEY_VERSION=${to}, restart, run keys:verify, then remove old keys`);
      return 0;
    }
    if (command.startsWith("backup:")) return await backupCommand(deps, config.DATABASE_URL, command, rest, out);
    if (command === "search:reindex") {
      const store = await getInstallStore(deps.db);
      if (!deps.search || !store) {
        out(deps.search ? "no store yet" : "MEILISEARCH_URL is not set; Postgres search needs no index");
        return 1;
      }
      out(`indexed ${await deps.search.reindex(store.id)} active product(s) in ${deps.search.id}`);
      return 0;
    }
    const status = await getSetupStatus(deps);
    if (!status.required) {
      out("setup is already complete");
      return 1;
    }
    out(`setup token: ${await issueSetupToken(deps.redis)}`);
    return 0;
  } finally {
    await deps.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}

async function backupCommand(deps: ReturnType<typeof buildDeps>, databaseUrl: string, command: string, rest: string[], out: (line: string) => void): Promise<number> {
  if (command === "backup:fingerprint") {
    out((await fingerprint(deps.db)).fingerprint);
    return 0;
  }
  if (command === "backup:restore") {
    const dir = rest.find((a) => !a.startsWith("--"));
    if (!dir || !rest.includes("--yes")) {
      out("usage: shopkit backup:restore <folder> --yes   (replaces every row in this database)");
      return 2;
    }
    const r = await restoreBackup(deps, resolve(dir), { databaseUrl, log: out });
    out(`fingerprint ${r.fingerprint} (backup ${r.expected}): ${r.identical ? "identical" : "DIFFERENT"}`);
    if (!r.identical) out(`  tables that differ: ${r.differences.join(", ")}`);
    out(`media restored: ${r.mediaRestored}, missing: ${r.missingMedia}`);
    return r.identical && r.missingMedia === 0 ? 0 : 1;
  }
  const store = await getInstallStore(deps.db);
  if (!store) {
    out("no store yet");
    return 1;
  }
  if (command === "backup:list") {
    for (const b of await listBackups(deps, store.id)) out(`${b.id}  ${b.status.padEnd(9)} ${b.createdAt.toISOString()}  ${b.trigger}  ${b.dbBytes ?? 0} bytes  ${b.storageProvider}:${b.prefix}`);
    return 0;
  }
  if (command === "backup:create") {
    const b = await requestBackup(deps, { type: "system" }, store.id, "manual", { queue: false });
    await runBackup(deps, b.id, { databaseUrl });
    out(b.id);
    return 0;
  }
  const [id, dir] = rest;
  if (!id || !dir) {
    out("usage: shopkit backup:download <id> <folder>");
    return 2;
  }
  await mkdir(resolve(dir), { recursive: true });
  out(`downloaded ${await downloadBackup(deps, store.id, id, resolve(dir))} file(s) to ${resolve(dir)}`);
  return 0;
}
