# Uber 06: Data model

Full DDL: [`apps/uber/db/schema.sql`](../../../apps/uber/db/schema.sql).

## Store per access pattern

| Data                                       | Access pattern                             | Store                                                      | Why                            |
| ------------------------------------------ | ------------------------------------------ | ---------------------------------------------------------- | ------------------------------ |
| **Live driver location**                   | 375k writes/s, "who's near X"              | **In-memory geo index** (Redis GEO / custom), fed by Kafka | Needed only _now_; rebuildable |
| **Trips, offers, status events, payments** | Transactional, point lookups by id         | **Postgres**, sharded by city                              | Needs constraints and ACID     |
| **Location history** (breadcrumbs)         | Append-only; read by trip for disputes, ML | **Kafka → Cassandra / S3 + Parquet**                       | Huge, write-once, time-series  |
| **Surge counters, driver heartbeats**      | Hot, approximate, expiring                 | **Redis** with TTL                                         | Loss is tolerable              |
| **Analytics**                              | Aggregations                               | Warehouse (BigQuery/Snowflake) via Kafka                   | Offline                        |

## Entity relationship

```mermaid
erDiagram
  RIDER ||--o{ TRIP : requests
  DRIVER ||--o{ TRIP : drives
  DRIVER ||--o{ VEHICLE : owns
  TRIP ||--o{ TRIP_OFFER : "offered to drivers"
  TRIP ||--o{ TRIP_STATUS_EVENT : "audit log"
  TRIP ||--o| PAYMENT : "paid by"
  TRIP ||--o{ RATING : "rated by"
```

## Invariants pushed into the database

```sql
-- A rider has at most one active trip. A driver has at most one active trip.
CREATE UNIQUE INDEX trips_one_active_per_rider_idx
  ON trips (rider_id) WHERE status IN ('MATCHING','DRIVER_ASSIGNED','ARRIVED','IN_PROGRESS');
CREATE UNIQUE INDEX trips_one_active_per_driver_idx
  ON trips (driver_id) WHERE status IN ('DRIVER_ASSIGNED','ARRIVED','IN_PROGRESS');
```

If two dispatchers race to assign the same driver, the **second insert/update violates the
partial unique index** and fails. The application logic is a first line of defence; the
database is the last.

## Keys and sharding

- `trip_id` is globally unique (prefixed UUID); **shard by city/region of pickup** so all
  traffic for a metro stays on that metro's cell.
- Secondary access "trips of rider R" → index on `(rider_id, created_at DESC)`, local to shard
  because riders mostly stay in one city. Cross-city history comes from the event-stream read model.
- `pickup_cell` (geohash/H3) on each trip: shard key for analytics and a bridge to surge data.

## Offers and audit

`trip_offers` records every offer (driver, distance, outcome). That is not bookkeeping for
its own sake: it powers acceptance-rate metrics, driver fairness, and debugging
"why was _that_ driver chosen?". `trip_status_events` is the append-only history of the state
machine; the `trips.status` column is its current projection.

## Location history schema (Cassandra)

```text
PRIMARY KEY ((trip_id), ts)       -- partition per trip, ordered by time
columns: lat, lng, speed, heading, accuracy
```

One partition per trip makes "replay this ride" a single partition scan, and TTL expires old data.
