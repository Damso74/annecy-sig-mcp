import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryRateLimitStore, RateLimitUnavailableError } from "../src/runtime/rateLimit.js";

describe("SEC-05 — expiration et borne des quotas mémoire", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("purge les IP expirées sans attendre leur retour ni une autre requête", async () => {
    const store = new InMemoryRateLimitStore();
    for (let i = 0; i < 1_000; i++) await store.increment(`ip:${i}`, 60_000);
    expect(store.size()).toBe(1_000);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(store.size()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await store.increment("ip:nouvelle", 60_000);
    expect(store.size()).toBe(1);
  });

  it("purge aussi à l'admission si l'horloge avance avant le timer", async () => {
    const store = new InMemoryRateLimitStore(2);
    await store.increment("ip:ancienne", 60_000);
    vi.setSystemTime(new Date("2026-12-09T12:02:00Z"));
    await store.increment("ip:nouvelle", 60_000);
    expect(store.size()).toBe(1);
  });

  it("refuse une nouvelle clé à saturation sans réinitialiser les quotas actifs", async () => {
    const store = new InMemoryRateLimitStore(2);
    await store.increment("ip:courte", 1_000);
    await store.increment("ip:longue", 60_000);

    await expect(store.increment("ip:refusée", 60_000)).rejects.toBeInstanceOf(RateLimitUnavailableError);
    expect(store.size()).toBe(2);
    expect((await store.increment("ip:longue", 60_000)).count).toBe(2);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.size()).toBe(1);
    expect((await store.increment("ip:nouvelle", 60_000)).count).toBe(1);
    expect((await store.increment("ip:longue", 60_000)).count).toBe(3);
    expect(store.size()).toBe(2);
  });

  it("annonce la prochaine expiration lors du refus à saturation", async () => {
    const store = new InMemoryRateLimitStore(1);
    await store.increment("ip:active", 2_500);
    await expect(store.increment("ip:refusée", 60_000)).rejects.toMatchObject({ retryAfterSeconds: 3 });
  });

  it("reprogramme une échéance plus proche puis conserve le compteur long", async () => {
    const store = new InMemoryRateLimitStore();
    await store.increment("ip:longue", 60_000);
    await store.increment("ip:courte", 1_000);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.size()).toBe(1);
    expect((await store.increment("ip:longue", 60_000)).count).toBe(2);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(store.size()).toBe(0);
  });

  it("annule le timer après suppression des compteurs", async () => {
    const store = new InMemoryRateLimitStore();
    await store.increment("ip:une", 1_000);
    await store.increment("ip:deux", 2_000);
    await store.reset("ip:une");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.size()).toBe(1);
    await store.reset();
    expect(store.size()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, -1, Infinity, NaN, 1.5])("refuse une capacité invalide : %s", value => {
    expect(() => new InMemoryRateLimitStore(value)).toThrow(RangeError);
  });
});
