import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { UpstashRedisRateLimitStore } from "../src/runtime/rateLimit.js";

const run = promisify(execFile);

// Test facultatif avec redis-server et redis-cli disponibles dans PATH.
it.runIf(process.env.TEST_LOCAL_REDIS === "1")("applique le quota et son expiration sur Redis", async () => {
  const dir = await mkdtemp(join(tmpdir(), "annecy-redis-"));
  const socket = join(dir, "redis.sock");
  const redis = spawn("redis-server", ["--port", "0", "--unixsocket", socket, "--unixsocketperm", "700",
    "--save", "", "--appendonly", "no", "--dir", dir], { stdio: "ignore" });
  const redisClosed = new Promise<void>(resolve => redis.once("close", () => resolve()));
  let spawnError: Error | undefined;
  redis.on("error", error => { spawnError = error; });

  async function command(...args: string[]): Promise<unknown> {
    const { stdout } = await run("redis-cli", ["-s", socket, "--json", ...args], { timeout: 1_000 });
    return JSON.parse(stdout) as unknown;
  }

  const rest = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const args = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      if (req.method !== "POST" || !Array.isArray(args) || args[0] !== "EVAL" || args.length !== 5) {
        throw new Error("Commande REST de test inattendue");
      }
      const result = await command(...args.map(String));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result }));
    } catch {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ error: "Erreur Redis de test" }));
    }
  });

  try {
    await expect.poll(async () => {
      if (spawnError) throw spawnError;
      return command("PING").catch(() => undefined);
    }, { timeout: 2_000 }).toBe("PONG");
    rest.listen(0, "127.0.0.1");
    await once(rest, "listening");
    const address = rest.address();
    if (!address || typeof address === "string") throw new Error("Port de test indisponible");
    const url = `http://127.0.0.1:${address.port}`;
    const stores = [new UpstashRedisRateLimitStore(url, randomUUID()), new UpstashRedisRateLimitStore(url, randomUUID())];
    const states = await Promise.all(stores.map(store => store.increment("quota", 5_000)));
    expect(states.map(state => state.count).sort()).toEqual([1, 2]);
    const ttl = await command("PTTL", "quota");
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(5_000);

    expect((await stores[0]!.increment("quota", 10_000)).count).toBe(3);
    expect(await command("PTTL", "quota")).toBeLessThanOrEqual(ttl as number);
    await command("PEXPIRE", "quota", "1");
    await pause(10);
    expect((await stores[1]!.increment("quota", 5_000)).count).toBe(1);

    await command("PERSIST", "quota");
    expect((await stores[0]!.increment("quota", 5_000)).count).toBe(2);
    expect(await command("PTTL", "quota")).toBeGreaterThan(0);
  } finally {
    if (rest.listening) await new Promise<void>(resolve => rest.close(() => resolve()));
    redis.kill();
    await redisClosed;
    await rm(dir, { recursive: true, force: true });
  }
});
