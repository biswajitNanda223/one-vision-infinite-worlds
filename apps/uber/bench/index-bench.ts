// Micro-benchmark of the driver index: location writes and nearby-driver reads.
//   REDIS_URL=... node bench/index-bench.ts
import { haversineKm } from "@ovw/geo";
import { indexBackends } from "../test/support.ts";

const DRIVERS = 5_000;
const WRITES = 20_000;
const READS = 5_000;
const CONCURRENCY = 50;

const rnd = ((): (() => number) => {
  let seed = 7;
  return () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
})();
const point = () => ({ lat: 12.85 + rnd() * 0.25, lng: 77.45 + rnd() * 0.25 }); // ~ greater Bengaluru

async function pool(
  total: number,
  work: (i: number) => Promise<unknown>,
): Promise<{ rate: number; p50: number; p99: number }> {
  const lat: number[] = [];
  let next = 0;
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < total) {
        const i = next++;
        const s = performance.now();
        await work(i);
        lat.push(performance.now() - s);
      }
    }),
  );
  lat.sort((a, b) => a - b);
  return {
    rate: total / ((performance.now() - t0) / 1000),
    p50: lat[Math.floor(lat.length * 0.5)] ?? 0,
    p99: lat[Math.floor(lat.length * 0.99)] ?? 0,
  };
}

for (const backend of indexBackends.filter((b) => b.available)) {
  const env = await backend.make();
  try {
    const fmt = (name: string, r: { rate: number; p50: number; p99: number }): string =>
      `${backend.name.padEnd(7)} ${name.padEnd(22)} ${String(Math.round(r.rate)).padStart(8)} ops/s  p50 ${r.p50.toFixed(3).padStart(7)} ms  p99 ${r.p99.toFixed(3).padStart(7)} ms\n`;
    for (let i = 0; i < DRIVERS; i++) {
      await env.index.upsert(
        { driverId: `d${i}`, location: point(), vehicleType: "MINI", available: true },
        0,
      );
    }
    process.stdout.write(
      fmt(
        `location ping (${DRIVERS} drv)`,
        await pool(WRITES, (i) =>
          env.index.upsert(
            {
              driverId: `d${i % DRIVERS}`,
              location: point(),
              vehicleType: "MINI",
              available: true,
            },
            0,
          ),
        ),
      ),
    );
    process.stdout.write(
      fmt(
        "nearby 5km, top 10",
        await pool(READS, () => env.index.nearby(point(), 5, "MINI", 10)),
      ),
    );
    // correctness spot-check so a fast-but-wrong index cannot "win"
    const o = point();
    const got = await env.index.nearby(o, 2, "MINI", 1000);
    for (const g of got)
      if (g.distanceKm > 2.01) throw new Error("returned a driver outside the radius");
    void haversineKm;
  } finally {
    await env.close();
  }
}
