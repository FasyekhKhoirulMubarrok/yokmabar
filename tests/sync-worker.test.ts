import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Job } from "bullmq";
import type { SyncJobData, SyncJobName } from "../src/jobs/queue.js";
import type { CatalogSyncResult } from "../src/services/catalog-sync.service.js";

type SyncJob = Job<SyncJobData, CatalogSyncResult, SyncJobName>;
const mocks = vi.hoisted(() => ({
  processor: undefined as ((job: SyncJob) => Promise<CatalogSyncResult>) | undefined,
  syncCatalog: vi.fn(), set: vi.fn(), get: vi.fn(), ttl: vi.fn(), eval: vi.fn(),
  add: vi.fn(), getJob: vi.fn(),
}));
vi.mock("bullmq", () => ({ Worker: class {
  constructor(_name: string, processor: (job: SyncJob) => Promise<CatalogSyncResult>) { mocks.processor = processor; }
  on() { return this; }
} }));
vi.mock("../src/db/redis.js", () => ({ redis: { set: mocks.set, get: mocks.get, ttl: mocks.ttl, eval: mocks.eval } }));
vi.mock("../src/jobs/queue.js", () => ({
  connectionOptions: {}, QUEUE_NAMES: { SYNC: "sync" }, syncQueue: { add: mocks.add, getJob: mocks.getJob },
}));
vi.mock("../src/services/catalog-sync.service.js", () => ({ syncCatalog: mocks.syncCatalog }));
import { triggerOndemandSync, getSyncStatus, SyncCooldownError } from "../src/jobs/sync.worker.js";

function job(attemptsMade = 0): SyncJob {
  return { id: "job-id", data: { type: "ondemand" }, opts: { attempts: 2 }, attemptsMade } as SyncJob;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.syncCatalog.mockReset().mockResolvedValue({ processed: 3, deactivated: 1 });
  mocks.set.mockReset().mockResolvedValue("OK");
  mocks.ttl.mockResolvedValue(900);
  mocks.add.mockReset().mockResolvedValue({});
  mocks.eval.mockResolvedValue(1);
});

describe("sync job lifecycle", () => {
  it("reserves cooldown atomically before accepting a manual sync", async () => {
    const id = await triggerOndemandSync();
    expect(mocks.set).toHaveBeenNthCalledWith(1, "sync:ondemand:cooldown", id, "EX", 900, "NX");
    expect(mocks.add).toHaveBeenCalledWith("ondemand-sync", { type: "ondemand" }, { jobId: id });
    expect(mocks.set).toHaveBeenLastCalledWith("sync:ondemand:last-job", id);
  });

  it("rejects repeated button presses during cooldown without queueing another job", async () => {
    mocks.set.mockResolvedValueOnce(null);
    await expect(triggerOndemandSync()).rejects.toBeInstanceOf(SyncCooldownError);
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it("releases its cooldown if enqueueing fails", async () => {
    mocks.add.mockRejectedValue(new Error("queue unavailable"));
    await expect(triggerOndemandSync()).rejects.toThrow("queue unavailable");
    expect(mocks.eval).toHaveBeenCalledWith(expect.stringContaining("ARGV[1]"), 1, "sync:ondemand:cooldown", expect.any(String));
  });

  it("retries a failed sync instead of skipping it due to cooldown", async () => {
    mocks.syncCatalog.mockRejectedValueOnce(new Error("temporary error"));
    await expect(mocks.processor!(job())).rejects.toThrow("temporary error");
    expect(mocks.eval).not.toHaveBeenCalled();
    await expect(mocks.processor!(job(1))).resolves.toEqual({ processed: 3, deactivated: 1 });
    expect(mocks.syncCatalog).toHaveBeenCalledTimes(2);
  });

  it("releases cooldown only after the final failed attempt", async () => {
    mocks.syncCatalog.mockRejectedValue(new Error("supplier unavailable"));
    await expect(mocks.processor!(job(1))).rejects.toThrow("supplier unavailable");
    expect(mocks.eval).toHaveBeenCalledWith(expect.any(String), 1, "sync:ondemand:cooldown", "job-id");
  });

  it("passes the brand scope only for partial jobs", async () => {
    const partialJob = job();
    partialJob.data = { type: "partial", brands: ["Free Fire"] };
    await mocks.processor!(partialJob);
    expect(mocks.syncCatalog).toHaveBeenCalledWith(["Free Fire"]);
  });

  it("reports actual completed job counts independently of cooldown", async () => {
    mocks.get.mockResolvedValue("job-id");
    mocks.getJob.mockResolvedValue({ getState: async () => "completed", returnvalue: { processed: 3, deactivated: 1 } });
    await expect(getSyncStatus()).resolves.toEqual({
      state: "completed", cooldown: 900, result: { processed: 3, deactivated: 1 }, message: null,
    });
  });

  it("reports failures rather than displaying cooldown as success", async () => {
    mocks.get.mockResolvedValue("job-id");
    mocks.getJob.mockResolvedValue({ getState: async () => "failed" });
    const status = await getSyncStatus();
    expect(status.state).toBe("failed");
    expect(status.result).toBeNull();
    expect(status.message).toContain("gagal");
  });
});
