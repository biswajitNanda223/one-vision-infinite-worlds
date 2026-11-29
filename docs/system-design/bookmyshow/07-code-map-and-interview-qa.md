# BookMyShow 07: Code map and interview Q&A

## Where each idea lives in the code

| Concept                                                                  | File                                                         |
| ------------------------------------------------------------------------ | ------------------------------------------------------------ |
| Inventory port + the contract it must honour                             | `apps/bookmyshow/src/inventory.ts`                           |
| In-memory implementation (tests, demo)                                   | same file: `InMemorySeatInventory`                           |
| **Postgres** implementation (ordered row locks, atomic confirm + outbox) | `apps/bookmyshow/src/pg/pg-inventory.ts`                     |
| **Redis + Lua** implementation                                           | `apps/bookmyshow/src/redis/redis-inventory.ts`, `scripts.ts` |
| Funnel, idempotency, saga, cancellation                                  | `apps/bookmyshow/src/booking-service.ts`                     |
| Payment port + fake gateway                                              | `apps/bookmyshow/src/payments.ts`                            |
| Catalog read model (memory + Postgres)                                   | `apps/bookmyshow/src/catalog.ts`, `src/pg/pg-catalog.ts`     |
| HTTP API (`/health`, `/ready`, ...)                                      | `apps/bookmyshow/src/api.ts` (router in `libs/http`)         |
| Schema + migration runner                                                | `apps/bookmyshow/db/migrations/`, `db/migrate.ts`            |
| Same contract suite across backends                                      | `apps/bookmyshow/test/inventory.contract.test.ts`            |
| Benchmark                                                                | `apps/bookmyshow/bench/inventory-bench.ts`                   |

## Run it

Without any infrastructure (in-memory; pg/redis tests are skipped):

```bash
npm ci --workspace=@ovw/bookmyshow --include-workspace-root
npm test --workspace=@ovw/bookmyshow
npm start --workspace=@ovw/bookmyshow                  # :3001, in-memory
```

With real Postgres and Redis (`docker compose up -d postgres redis`, or any local install):

```bash
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
export REDIS_URL=redis://localhost:6379
npm test  --workspace=@ovw/bookmyshow    # the SAME contract suite now also runs on pg + redis
npm run bench --workspace=@ovw/bookmyshow
npm run seed  --workspace=@ovw/bookmyshow              # migrate + load the demo show
INVENTORY=pg npm start --workspace=@ovw/bookmyshow     # or INVENTORY=redis
```

Or the whole stack: `docker compose up --build` then use `localhost:3001`.

```bash
# Hold seats A1+A2, then pay (shw_1 is a far-future demo show).
curl -s -XPOST localhost:3001/holds -H 'x-user-id: u1' -H 'content-type: application/json' \
  -d '{"showId":"shw_1","seatIds":["A1","A2"]}'
curl -s -XPOST localhost:3001/bookings -H 'x-user-id: u1' -H 'idempotency-key: k1' \
  -H 'content-type: application/json' -d '{"holdId":"<id from above>","paymentToken":"tok_ok"}'
```

## Practice questions

**Q: Two users click the same seat at the same instant. What happens?**
The hold is one conditional atomic write. The database serialises the two updates; the
first matches the row, the second sees `HELD` and updates zero rows, so it gets `409`.

**Q: User abandons checkout. How do seats come back?**
The hold carries `expires_at`. The availability predicate treats expired holds as free
(lazy expiry), and a janitor tidies rows. No dependence on a timer firing.

**Q: Why not lock the seat in the DB until payment completes?**
Locks must last milliseconds. Human-time locks exhaust connections. Use an expiring
reservation row instead.

**Q: Payment succeeded but the app crashed before confirming. Now what?**
Reconciliation finds `CAPTURED` with no `CONFIRMED` booking. Because we froze the hold
during payment, the seats are still reserved, so we complete the booking; otherwise refund.

**Q: How do you stop double charging on a retry?**
Idempotency key, unique per user, enforced in our DB and forwarded to the gateway.

**Q: Hot show: 100k concurrent users. What changes?**
Waiting room, cached seat map plus WebSocket deltas, rate limits, and (if the shard saturates)
move that show's holds to Redis+Lua with Postgres still authoritative at confirm.

**Q: SQL vs NoSQL?**
SQL for inventory (multi-row atomicity, constraints). NoSQL/cache is fine for catalog reads
and the seat-map cache.

**Q: CAP?**
Inventory chooses **consistency** over availability (reject rather than double-sell).
Catalog chooses **availability** (serve slightly stale data).

**Q: Where could you cheat the design?**
Refunds are async, notifications are best effort, the seat map is stale-tolerant. The
_only_ hard-consistent operation is hold/confirm, which keeps it fast and small.

## Extensions to discuss

Dynamic pricing, group bookings with adjacent-seat suggestions, wait-list when sold
out, food-and-beverage add-ons, partner (theatre) integrations over a different API, GST
and fees breakdown, fraud detection on hold hoarding.
