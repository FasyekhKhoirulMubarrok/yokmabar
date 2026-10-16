import { Worker, type Job } from "bullmq";
import { randomUUID } from "crypto";
import { redis } from "../db/redis.js";
import { connectionOptions, QUEUE_NAMES, syncQueue, type SyncJobData, type SyncJobName } from "./queue.js";
import { syncCatalog, type CatalogSyncResult } from "../services/catalog-sync.service.js";

const ONDEMAND_COOLDOWN_KEY = "sync:ondemand:cooldown";
const ONDEMAND_LAST_JOB_KEY = "sync:ondemand:last-job";
const ONDEMAND_COOLDOWN_TTL = 60 * 15;
const POPULAR_BRANDS = ["Mobile Legends", "Free Fire", "PUBG Mobile", "Genshin Impact", "Valorant"] as const;

export class SyncCooldownError extends Error {
  constructor(public readonly cooldown: number) {
    super(`Cooldown aktif. Coba lagi dalam ${cooldown} detik.`);
    this.name = "SyncCooldownError";
  }
}

async function releaseCooldown(jobId: string): Promise<void> {
  await redis.eval(
    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
    1, ONDEMAND_COOLDOWN_KEY, jobId,
  );
}

async function processSync(job: Job<SyncJobData, CatalogSyncResult, SyncJobName>): Promise<CatalogSyncResult> {
  try {
    console.info(`[sync-worker] ${job.data.type} sync dimulai — job ${job.id}`);
    const result = await syncCatalog(job.data.type === "partial" ? job.data.brands ?? [...POPULAR_BRANDS] : undefined);
    console.info(`[sync-worker] Sync selesai — ${result.processed} produk diproses, ${result.deactivated} dinonaktifkan.`);
    return result;
  } catch (err) {
    // Admission cooldown must not skip retries of an already accepted job.
    if (job.data.type === "ondemand" && job.attemptsMade >= (job.opts.attempts ?? 1) - 1 && job.id !== undefined) {
      await releaseCooldown(job.id).catch((cleanupError: unknown) => {
        console.error("[sync-worker] Gagal melepas cooldown:", cleanupError);
      });
    }
    throw err;
  }
}

export const syncWorker = new Worker<SyncJobData, CatalogSyncResult, SyncJobName>(
  QUEUE_NAMES.SYNC, processSync,
  { connection: { ...connectionOptions, maxRetriesPerRequest: null }, concurrency: 1 },
);
syncWorker.on("failed", (job, err) => {
  console.error(`[sync-worker] Job ${job?.id ?? "unknown"} (${job?.data.type ?? "-"}) gagal: ${err.message}`);
});
syncWorker.on("error", (err) => console.error("[sync-worker] Worker error:", err));

export async function registerSyncSchedules(): Promise<void> {
  // Hapus jadwal lama agar tidak duplikat saat restart
  const repeatable = await syncQueue.getRepeatableJobs();
  for (const job of repeatable) {
    await syncQueue.removeRepeatableByKey(job.key);
  }

  // Full sync jam 03.00 WIB = 20.00 UTC
  await syncQueue.add(
    "full-sync",
    { type: "full" },
    { repeat: { pattern: "0 20 * * *" }, jobId: "full-sync-daily" },
  );

  // Partial sync setiap 6 jam
  await syncQueue.add(
    "partial-sync",
    { type: "partial", brands: [...POPULAR_BRANDS] },
    { repeat: { every: 6 * 60 * 60 * 1000 }, jobId: "partial-sync-6h" },
  );

  console.info("[sync-worker] Jadwal sync terdaftar: full (03.00 WIB), partial (tiap 6 jam).");
}

/** Reserve the cooldown atomically before admitting an on-demand job. */
export async function triggerOndemandSync(): Promise<string> {
  const jobId = `ondemand-sync-${randomUUID()}`;
  const admitted = await redis.set(ONDEMAND_COOLDOWN_KEY, jobId, "EX", ONDEMAND_COOLDOWN_TTL, "NX");
  if (admitted === null) {
    throw new SyncCooldownError(Math.max(1, await redis.ttl(ONDEMAND_COOLDOWN_KEY)));
  }
  try {
    await syncQueue.add("ondemand-sync", { type: "ondemand" }, { jobId });
    await redis.set(ONDEMAND_LAST_JOB_KEY, jobId);
    return jobId;
  } catch (err) {
    await releaseCooldown(jobId);
    throw err;
  }
}

export async function getSyncStatus() {
  const [ttl, jobId] = await Promise.all([
    redis.ttl(ONDEMAND_COOLDOWN_KEY), redis.get(ONDEMAND_LAST_JOB_KEY),
  ]);
  const job = jobId === null ? undefined : await syncQueue.getJob(jobId);
  const state = job === undefined ? "idle" : await job.getState();
  return {
    cooldown: Math.max(0, ttl),
    state,
    result: state === "completed" ? job?.returnvalue ?? null : null,
    message: state === "failed" ? "Sinkronisasi gagal. Periksa log server lalu coba lagi." : null,
  };
}

export async function closeSyncWorker(): Promise<void> {
  await syncWorker.close();
}
