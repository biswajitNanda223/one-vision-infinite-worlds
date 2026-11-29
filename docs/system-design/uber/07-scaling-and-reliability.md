# Uber 07: Scaling, reliability, failure modes

## Scaling axes

| Component         | Bottleneck                             | Strategy                                                                                                     |
| ----------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Location ingest   | 375k writes/s, millions of connections | Stateless gateways (scale connections), batch into Kafka (partition by driver id or cell)                    |
| Geo index         | Write throughput, blast radius         | Shard by region then geohash prefix; replicas for read fan-out                                               |
| Dispatch          | Spiky, event-heavy                     | City-scoped workers; partition by `trip_id` so one trip is handled by one worker at a time                   |
| Trip DB           | Writes ~1k/s peak                      | Postgres per city; vertical headroom is large                                                                |
| Maps / ETA        | CPU on routing                         | Precomputed contraction hierarchies, cache popular OD pairs, coarse straight-line prefilter before exact ETA |
| Rider map updates | Fan-out                                | WebSocket gateway, push only when moved > threshold, client-side interpolation                               |

### Reducing location load

- Adaptive ping rate: fast when on trip or in a busy cell, slow when idle or stationary.
- Delta/compact encoding; batch several pings per message on bad networks.
- Only **available** drivers need to be in the dispatch index; busy drivers go to a
  separate "on-trip" store for rider tracking.

## Failure analysis

| If this dies             | Impact                                                | Mitigation                                                                                                                       |
| ------------------------ | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| A Location Service shard | New requests in that cell see fewer drivers for ~30 s | Replica takes over; rebuild index from Kafka replay                                                                              |
| Kafka partition          | Stale locations                                       | Producer retries, multi-AZ brokers; matching degrades to last-known positions                                                    |
| Dispatch worker          | In-flight offers stall                                | Offers are persisted with `expiresAt`; another worker picks up on `tick`. All transitions are conditional writes → safe to retry |
| Trip DB primary          | New trips fail                                        | Sync standby failover; **ongoing trips continue** in the driver/rider apps and reconcile after                                   |
| Push provider            | Driver never sees offer                               | Offer TTL expires and next driver is tried; fall back to in-app WebSocket + SMS                                                  |
| Payment                  | Can't charge at completion                            | Trip completes anyway; charge asynchronously with retries; "debt" lock on next request                                           |
| Whole city cell          | Metro outage                                          | Cells are independent; failover to a standby region with last Kafka offsets                                                      |

### Design principle: degrade, never block the trip

During a partial outage, the **ride in progress must complete**. The driver app can run
offline with local state and sync later. New requests can be rejected gracefully
("high demand, try again") rather than corrupting state.

## Consistency choices

| Operation                   | Consistency                | Why                          |
| --------------------------- | -------------------------- | ---------------------------- |
| Claim driver for an offer   | Strong (conditional write) | Prevent double-assignment    |
| Trip status transition      | Strong, versioned          | State machine integrity      |
| Driver location, surge, ETA | Eventual                   | Stale by seconds is harmless |
| Rider's driver map          | Eventual, interpolated     | Smoothness over precision    |

This is the **PACELC** posture: the money- and assignment-critical path chooses consistency;
perception-only paths choose latency and availability.

## Observability

- **SLIs:** request-to-first-offer p50/p99, offer acceptance rate, time-to-assign, match
  success rate, cancellation rate by stage, location freshness (age of newest ping per
  cell), index size vs expected online drivers.
- **Business invariants as alerts:** a driver with two active trips (must be zero), trips
  stuck in `MATCHING` beyond timeout, drivers `OFFERED` with no live offer (leaked claims).
- **Leaked claim janitor:** drivers stuck `OFFERED` or `ON_TRIP` longer than any plausible
  trip are reset by reconciliation.

## Security and safety

- Rider and driver identities verified; share-trip links; masked phone numbers.
- Location privacy: rider location visible to the driver only after assignment, and driver
  location to the rider only during the trip.
- Anti-fraud: GPS spoofing detection, fake trip rings, promo abuse.
