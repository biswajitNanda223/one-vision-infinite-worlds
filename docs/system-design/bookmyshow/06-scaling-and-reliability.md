# BookMyShow 06: Scaling, caching, reliability

## Request path by temperature

| Path                           | Share            | Store                    | Technique                                |
| ------------------------------ | ---------------- | ------------------------ | ---------------------------------------- |
| Poster/static                  | huge             | CDN                      | Immutable URLs, long TTL                 |
| Browse (cities, movies, shows) | ~100x            | Redis → Postgres replica | TTL 30–60 s, invalidate on partner write |
| Seat map                       | high             | Redis (2–5 s) → Postgres | Cache + push deltas via WebSocket        |
| Hold / book / cancel           | low but critical | Postgres primary         | Shard by `show_id`, conditional writes   |

## Caching rules

- Cache **catalog**, not **inventory truth**. The seat-map cache may say "available" for a
  seat that was just held; the `hold` is the authority and answers `409`.
- **Stampede protection** on hot keys (a new movie page): single-flight / request
  coalescing and jittered TTLs so a million keys do not expire together.
- Negative caching for "show not found" to absorb scraping.

## Scaling the database

1. **Vertical + read replicas** carries you surprisingly far (300 writes/s).
2. **Partition** `show_seats` by date; drop old partitions in O(1).
3. **Shard by `show_id`** (or by city) when one primary saturates. The hot path is
   single-shard, so there are no cross-shard transactions.
4. Hot show on a shard: move inventory for that show to Redis (see [04](04-seat-locking.md)).

## Failure analysis (go box by box)

| If this dies             | Impact                          | Mitigation                                                                                                |
| ------------------------ | ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Redis seat-map cache     | Slower reads, more DB load      | Fall back to replica; keep a circuit breaker                                                              |
| Postgres primary         | Bookings stop; browse continues | Synchronous standby + automatic failover; reads served from cache/replicas                                |
| Payment gateway          | Cannot confirm                  | Timeouts + circuit breaker; hold stays frozen for the grace window, then releases; multi-gateway failover |
| Kafka                    | No notifications/indexing       | Outbox buffers events in Postgres; relay resumes. **Booking still succeeds**                              |
| Booking service instance | In-flight request lost          | Stateless; idempotency key makes the client's retry safe                                                  |
| Whole region             | Outage                          | Active/passive multi-region; inventory is single-writer per show so no split-brain                        |

### Why inventory is never multi-master

Two regions both accepting writes for show X can both sell F7. Conflict _resolution_ after
the fact means refunding someone. Keep **one writer per show** (home region by theatre
city) and let other regions read.

## Observability

- **SLIs:** hold success rate, p99 hold latency, `409` ratio per show (a spike means a hot
  show), payment success rate, hold-to-booking conversion, reconciliation mismatches.
- **Tracing** with the booking id from gateway through payment.
- **Alert on business invariants**, not just CPU: "any seat with two CONFIRMED bookings"
  must be impossible, so check it continuously anyway.

## Security and abuse

- Per-user and per-IP rate limits on `POST /holds`; bot detection on hot releases.
- Cap seats per booking (6). Cap concurrent live holds per user to stop one user
  hoarding a theatre.
- PCI scope: never touch card numbers; the client sends gateway-issued tokens only.
