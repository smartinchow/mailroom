import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ update: vi.fn(async () => ({})), send: vi.fn(), queuedAt: new Date() }));
vi.mock("../redis.js", () => {
  const multi = { incr: () => multi, decr: () => multi, expire: () => multi, exec: async () => [[null, 1], [null, 1], [null, 1]] } as any;
  const redis = { multi: () => multi, get: async () => '{"html":"x"}', del: async () => 1 };
  return { redis, newRedis: () => redis };
});
vi.mock("../logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../queue.js", () => ({ SEND_QUEUE: "send", MAINTENANCE_QUEUE: "m", PURGE_BODIES_JOB: "p", DOMAIN_VERIFY_JOB: "d", sendQueue: { add: vi.fn() } }));
vi.mock("../domains.js", () => ({ verifyPendingDomains: vi.fn() }));
vi.mock("../purge.js", () => ({ purgeExpiredBodies: vi.fn() }));
vi.mock("../carriers/index.js", () => ({ carrierFor: () => ({ type: "acs", send: h.send }) }));
vi.mock("../db.js", () => ({
  prisma: {
    message: {
      findUnique: async () => ({ id: "m1", status: "QUEUED", projectId: "p", project: { hourlyCap: null }, from: "a@b.c", to: ["x@y.z"], cc: [], bcc: [], subject: "s", headers: {}, attachments: [], queuedAt: h.queuedAt }),
      update: h.update,
    },
    carrier: { findUnique: async () => ({ id: "c", enabled: true, ratePerSecond: 9, ratePerHour: 9 }) },
  },
}));
const { processSend, throttleDelayMs } = await import("../worker.js");
const job = () => ({ data: { messageId: "m1", carrierId: "c" }, attemptsMade: 0, opts: { attempts: 5 }, moveToDelayed: vi.fn(async () => {}) }) as any;
const throttled = () => Object.assign(new Error("429"), { statusCode: 429, sendThrottled: true, retryAfterInMs: 1_800_000 });

describe("carrier throttling in the send worker", () => {
  beforeEach(() => { h.update.mockClear(); h.send.mockReset(); h.queuedAt = new Date(); });

  it("parks a refused send as QUEUED for Retry-After", async () => {
    h.send.mockRejectedValue(throttled());
    const j = job();
    await expect(processSend(j, "t")).rejects.toMatchObject({ name: "DelayedError" });
    const wait = j.moveToDelayed.mock.calls[0][0] - Date.now();
    expect(wait).toBeGreaterThan(1_790_000);
    expect(wait).toBeLessThan(1_831_000);
    expect(h.update).toHaveBeenLastCalledWith({ where: { id: "m1" }, data: { status: "QUEUED" } });
  });

  it("stops deferring after 12 hours", async () => {
    h.queuedAt = new Date(Date.now() - 13 * 3_600_000);
    h.send.mockRejectedValue(throttled());
    const j = job();
    await expect(processSend(j, "t")).rejects.toThrow("429");
    expect(j.moveToDelayed).not.toHaveBeenCalled();
  });

  it("only defers a refused send", () => {
    expect(throttleDelayMs(new Error("x"))).toBeNull();
    expect(throttleDelayMs({ statusCode: 429, sendThrottled: false })).toBeNull();
  });
});
