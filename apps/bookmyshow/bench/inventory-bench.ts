// Micro-benchmark of the seat-hold hot path, per backend.
//   DATABASE_URL=... REDIS_URL=... node bench/inventory-bench.ts
//
// Two workloads:
//   spread   - every request wants a DIFFERENT seat (the normal case)
//   hot-seat - every request wants the SAME seat (the blockbuster case). Exactly 1 may win.
import { backends, uniqueShowId } from "../test/support.ts";

const SPREAD = 2_000;
const HOT = 2_000;
const CONCURRENCY = 50;

const pct = (sorted: number[], p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
const seat = (i: number): string => `S${i}`;

async function runPool(
  total: number,
  work: (i: number) => Promise<unknown>,
): Promise<{ ms: number; lat: number[]; ok: number; failed: number }> {
  const lat: number[] = [];
  let next = 0;
  let ok = 0;
  let failed = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < total) {
        const i = next++;
        const t0 = performance.now();
        try {
          await work(i);
          ok++;
        } catch {
          failed++;
        }
        lat.push(performance.now() - t0);
      }
    }),
  );
  return { ms: performance.now() - started, lat: lat.sort((a, b) => a - b), ok, failed };
}

for (const backend of backends.filter((b) => b.available)) {
  const env = await backend.make();
  try {
    const show = uniqueShowId();
    await env.prepareShow(
      show,
      Array.from({ length: SPREAD + 1 }, (_, i) => seat(i)),
    );

    const spread = await runPool(SPREAD, (i) =>
      env.inv.hold(show, `u${i}`, [seat(i)], 60_000),
    );
    const hot = await runPool(HOT, (i) =>
      env.inv.hold(show, `h${i}`, [seat(SPREAD)], 60_000),
    );
    const row = (name: string, r: typeof spread): string =>
      `${backend.name.padEnd(7)} ${name.padEnd(9)} ${String(Math.round((r.ok + r.failed) / (r.ms / 1000))).padStart(7)} req/s  ` +
      `p50 ${pct(r.lat, 0.5).toFixed(2).padStart(6)} ms  p99 ${pct(r.lat, 0.99).toFixed(2).padStart(6)} ms  ` +
      `won ${String(r.ok).padStart(4)}  rejected ${String(r.failed).padStart(4)}`;
    process.stdout.write(`${row("spread", spread)}\n${row("hot-seat", hot)}\n`);
    if (hot.ok !== 1) throw new Error(`INVARIANT BROKEN: ${hot.ok} winners for one seat`);
  } finally {
    await env.close();
  }
}
