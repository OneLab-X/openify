import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backups, eq, media, products } from "@shopkit/db";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createProduct, downloadBackup, fingerprint, listBackups, pruneBackups, requestBackup, restoreBackup, runBackup, setSetting, uploadMedia } from "../src/index.js";
import { makeStore, png } from "./catalog-fixtures.js";
import { makeDeps, type TestDeps } from "./harness.js";

const actor = { type: "system" as const };
let deps: TestDeps;
beforeAll(async () => {
  deps = await makeDeps();
  await deps.reset();
});
afterAll(() => deps.close());

describe("backups", () => {
  it("backup → wipe → restore yields an identical store, local media included", async () => {
    const databaseUrl = inject("databaseUrl");
    const storeId = await makeStore(deps);
    const m = await uploadMedia(deps, actor, storeId, { filename: "red.png", data: await png(40, 30) });
    await createProduct(deps, actor, storeId, { title: "Kurta", status: "active", mediaIds: [m.id], variants: [{ options: [], price: 120_000 }] });
    // The backup request itself writes an audit row, so fingerprint after it.
    const b = await requestBackup(deps, actor, storeId, "manual", { queue: false });
    const before = await fingerprint(deps.db);
    expect(await runBackup(deps, b.id, { databaseUrl })).toMatchObject({ status: "completed" });
    const [row] = await deps.db.select().from(backups).where(eq(backups.id, b.id));
    expect(row).toMatchObject({ status: "completed", fingerprint: before.fingerprint, mediaCount: 1 });
    expect(row!.mediaCopied).toBeGreaterThan(0);

    const out = await mkdtemp(join(tmpdir(), "shopkit-restore-"));
    expect(await downloadBackup(deps, storeId, b.id, out)).toBeGreaterThanOrEqual(3);
    expect((await readdir(out)).sort()).toEqual(["db.dump", "manifest.json", "media"]);

    // "Wipe": data and media files gone.
    await deps.db.delete(products);
    await deps.db.delete(media);
    await rm(join(deps.runtime.dataDir, "media"), { recursive: true, force: true });
    expect((await fingerprint(deps.db)).fingerprint).not.toBe(before.fingerprint);

    const r = await restoreBackup(deps, out, { databaseUrl });
    expect(r).toMatchObject({ identical: true, missingMedia: 0, differences: [] });
    expect(r.mediaRestored).toBeGreaterThan(0);
    expect((await listBackups(deps, storeId)).find((x) => x.id === b.id)?.status).toBe("completed");
  }, 60_000);

  it("keeps only the configured number of backups", async () => {
    const databaseUrl = inject("databaseUrl");
    const [{ id: storeId }] = (await deps.db.execute<{ id: string }>("select id from stores limit 1")).rows as [{ id: string }];
    await setSetting(deps.db, storeId, "backups.config", { enabled: true, intervalHours: 24, retain: 1 });
    const b = await requestBackup(deps, actor, storeId, "manual", { queue: false });
    await runBackup(deps, b.id, { databaseUrl });
    expect(await pruneBackups(deps, storeId)).toBe(0);
    const left = await listBackups(deps, storeId);
    expect(left.map((x) => x.id)).toEqual([b.id]);
  }, 60_000);
});
