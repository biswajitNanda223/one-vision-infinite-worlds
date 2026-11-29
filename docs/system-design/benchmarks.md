# Benchmarks: what they say and what they do not

Run them yourself (Postgres and Redis required for those rows):

```bash
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres REDIS_URL=redis://localhost:6379
npm run bench --workspace=@ovw/bookmyshow
npm run bench --workspace=@ovw/uber
```

Measured on a 4-core x86_64 sandbox with Postgres 16 and Redis 7 on the **same machine** as the
benchmark client, 50 concurrent requests, Node 22.

## BookMyShow: seat hold (`apps/bookmyshow/bench/inventory-bench.ts`)

| Backend   | Workload                 | req/s |     p50 |     p99 | Winners |
| --------- | ------------------------ | ----: | ------: | ------: | ------- |
| memory    | spread (different seats) | ~261k | 0.11 ms |  2.0 ms | 2000    |
| memory    | hot seat (same seat)     | ~176k | 0.27 ms | 0.40 ms | **1**   |
| Postgres  | spread                   | ~3.5k | 12.9 ms |   27 ms | 2000    |
| Postgres  | hot seat                 | ~5.1k |  9.2 ms |   17 ms | **1**   |
| Redis+Lua | spread                   |  ~83k | 0.50 ms |  1.9 ms | 2000    |
| Redis+Lua | hot seat                 |  ~64k | 0.58 ms |  4.6 ms | **1**   |

The benchmark **fails loudly** if a hot-seat run ever has more than one winner, so a fast but wrong
implementation cannot "win" it.

## Uber: driver index (`apps/uber/bench/index-bench.ts`), 5,000 drivers

| Backend   | Operation           | ops/s |     p50 |    p99 |
| --------- | ------------------- | ----: | ------: | -----: |
| memory    | location ping       | ~690k | 0.04 ms | 0.2 ms |
| memory    | nearby 5 km, top 10 | ~4.8k |  9.4 ms |  18 ms |
| Redis GEO | location ping       |  ~34k |  1.3 ms | 4.2 ms |
| Redis GEO | nearby 5 km, top 10 | ~7.6k |  6.4 ms |  14 ms |

## How to read these honestly

- **Closed-loop latency is inflated.** With 50 requests in flight on a single thread, each waits behind
  the others, so the in-memory "nearby" p50 of ~9 ms is queueing; the work per query is about
  1 / 4,800 s = **0.2 ms**. Throughput is the trustworthy number there.
- **Same-machine numbers flatter the network.** Real deployments add 0.3-1 ms per Postgres/Redis
  round trip, and Postgres in production is fsync-bound on durable commits.
- **Postgres is the slowest and that is fine.** ~3.5k holds/s is more than 10x the **300 bookings/s
  peak** estimated in [01](bookmyshow/01-requirements-and-estimation.md). Redis is for the one show
  that goes viral, not for everyone.
- **A hot seat is not slower than spread seats** on Postgres (it is slightly faster): losers fail
  fast after waiting on the winner's short row lock and re-checking.
- **Uber's real bottleneck is not here.** 375k location writes/s needs many shards of a service like
  the Redis one above, behind stateless gateways; one Redis node at ~34k pings/s covers roughly
  135k drivers pinging every 4 s.
- A sandbox is not a benchmark lab: run on your hardware before quoting any number.
