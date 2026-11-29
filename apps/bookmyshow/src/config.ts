export type InventoryBackend = "memory" | "pg" | "redis";

export interface Config {
  port: number;
  backend: InventoryBackend;
  databaseUrl: string | undefined;
  redisUrl: string | undefined;
}

/** Fail at startup, with a clear message, instead of failing on the first request. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const backend = (env["INVENTORY"] ?? "memory") as InventoryBackend;
  if (!["memory", "pg", "redis"].includes(backend)) {
    throw new Error(`INVENTORY must be memory|pg|redis, got "${backend}"`);
  }
  const port = Number(env["PORT"] ?? 3001);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid PORT "${env["PORT"]}"`);
  }
  const databaseUrl = env["DATABASE_URL"];
  const redisUrl = env["REDIS_URL"];
  if (backend === "pg" && !databaseUrl)
    throw new Error("INVENTORY=pg requires DATABASE_URL");
  if (backend === "redis" && !redisUrl)
    throw new Error("INVENTORY=redis requires REDIS_URL");
  return { port, backend, databaseUrl, redisUrl };
}
