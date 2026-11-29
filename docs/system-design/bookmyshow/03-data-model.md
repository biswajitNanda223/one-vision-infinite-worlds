# BookMyShow 03: Data model

Full DDL: [`apps/bookmyshow/db/migrations/001_init.sql`](../../../apps/bookmyshow/db/migrations/001_init.sql).
Migrations are versioned files applied by `db/migrate.ts` (an advisory-locked runner that records
what it applied in `schema_migrations`, safe to run from many pods at once).

> **Service boundary.** There is no `users` table and no foreign key to one: users belong to the
> User service (database-per-service). This service stores the opaque `user_id` only. In the ER
> diagram below, `USER` is an external entity.

## Why a relational database here

The deciding requirement is **"hold these 4 seats or none of them."** That is a
multi-row atomic operation with a correctness constraint. Relational databases give us
transactions, constraints and conditional updates for free. Wide-column stores make this
painful (lightweight transactions, single-partition limits). So:

- **Postgres** for catalog, inventory, bookings, payments.
- **Redis** for cached seat maps, rate limits, and (optionally) fast hold TTLs.
- **Elasticsearch** for search.
- **Kafka** for events. **S3** for tickets/invoices.

## Entity relationship

```mermaid
erDiagram
  CITY ||--o{ THEATRE : has
  THEATRE ||--o{ SCREEN : has
  SCREEN ||--o{ SEAT : "physical layout"
  MOVIE ||--o{ SHOW : "is scheduled as"
  SCREEN ||--o{ SHOW : hosts
  SHOW ||--o{ SHOW_PRICE : "price per category"
  SHOW ||--o{ SHOW_SEAT : "inventory (contended)"
  SEAT ||--o{ SHOW_SEAT : "instance per show"
  USER ||--o{ BOOKING : makes
  SHOW ||--o{ BOOKING : "booked for"
  BOOKING ||--|{ BOOKING_SEAT : contains
  SHOW_SEAT ||--o| BOOKING_SEAT : "sold as"
  BOOKING ||--o{ PAYMENT : "paid by"
```

## The three tiers of data

| Tier                  | Tables                                                  | Shape          | Treatment                                            |
| --------------------- | ------------------------------------------------------- | -------------- | ---------------------------------------------------- |
| **Static layout**     | `cities, theatres, screens, seats`                      | Rarely changes | Cache hard, replicate                                |
| **Schedule**          | `movies, shows, show_prices`                            | Changes daily  | Cache with TTL, invalidate on write                  |
| **Inventory + money** | `show_seats, bookings, booking_seats, payments, outbox` | Hot, contended | Primary only, strong consistency, shard by `show_id` |

### `holds`: the reservation intent

A `holds` row (`id, show_id, user_id, seat_ids[], status, expires_at`) is what payment and expiry
operate on; `show_seats` rows point back to it via `hold_id`. Status moves
`ACTIVE → PAYING → CONFIRMED`, or `ACTIVE/PAYING → RELEASED/EXPIRED`. Every transition locks the hold
row (`SELECT ... FOR UPDATE`), so concurrent pay/cancel/expire on one hold serialise.

### `show_seats`: the contended table

One row per `(show_id, seat_id)`, created when a show is scheduled (200 rows per show).

```
PRIMARY KEY (show_id, seat_id)
status           AVAILABLE | HELD | BOOKED
hold_id, hold_user_id, hold_expires_at     -- set while HELD
booking_id                                  -- set when BOOKED
CHECK (status <> 'HELD'   OR (hold_id IS NOT NULL AND hold_expires_at IS NOT NULL))
CHECK (status <> 'BOOKED' OR booking_id IS NOT NULL)
```

Why a **row per show seat** and not "one row per show with a bitmap"?
A bitmap makes every booking on a show contend on the _same_ row. Row-per-seat means
two people buying A1 and H9 never block each other. Contention only happens when they
truly want the same seat.

The `CHECK` constraints make illegal states unrepresentable even if a bug slips into
application code. **Push invariants into the database whenever you can.**

## Indexes and why

| Index                                                      | Serves                                                         |
| ---------------------------------------------------------- | -------------------------------------------------------------- |
| `shows (movie_id, starts_at)`                              | "Show timings for movie M from now"                            |
| `shows` `EXCLUDE USING gist (screen_id, tstzrange(...))`   | A screen can never have two overlapping shows (enforced by DB) |
| `show_seats` PK prefix `(show_id)`                         | Whole seat map for a show in one index range scan              |
| partial `show_seats (hold_expires_at) WHERE status='HELD'` | Janitor finds lapsed holds without scanning 40M rows           |
| `bookings UNIQUE (user_id, idempotency_key)`               | Retry/double-click protection                                  |
| partial indexes on `outbox WHERE published_at IS NULL`     | Relay only scans unsent events                                 |

## Sharding

- **Shard key: `show_id`.** Every hold/confirm touches exactly one show, so each is
  single-shard. No distributed transactions on the hot path.
- A show's `show_seats`, its `bookings` and `outbox` rows live on the same shard
  (co-location). User-facing "my bookings" is a secondary index/read model keyed by
  `user_id`, built from the event stream.
- Partition `show_seats` by show date; detach and archive partitions older than ~30 days.

## Money

`BIGINT` minor units. Prices are stored per `(show, category)` so a partner can run
cheaper Tuesday shows, and the booking records the **price actually charged** per seat in
`booking_seats.price` so later price changes never rewrite history.
