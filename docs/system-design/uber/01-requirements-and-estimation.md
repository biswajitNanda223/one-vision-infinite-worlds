# Uber 01: Requirements and estimation

## Functional requirements

1. **Rider:** get a fare quote, request a ride (pickup, dropoff, vehicle type), see the
   assigned driver approaching on a live map, pay, rate.
2. **Driver:** go online/offline, stream location, receive and accept/decline offers,
   navigate, start/complete the trip.
3. **Matching:** assign the best nearby available driver quickly.
4. **Pricing:** upfront fare with surge when demand exceeds supply.
5. **Trip lifecycle:** requested → matched → driver arrives → in progress → completed/cancelled.

## Non-functional requirements

| Property           | Target                                                         | Why                                                         |
| ------------------ | -------------------------------------------------------------- | ----------------------------------------------------------- |
| Match latency      | first offer to a driver **< 1 s**, assignment typically < 10 s | Riders abandon quickly.                                     |
| Location freshness | driver position ≤ ~5 s old                                     | Staleness means bad matches and a jumpy map.                |
| Availability       | 99.99% for request + match                                     | The business _is_ this path.                                |
| Consistency        | **Strong per trip and per driver**, eventual for map views     | A driver must never get two trips.                          |
| Scale-out          | By geography (city/region)                                     | Traffic is local; Mumbai riders never need Chicago drivers. |

**Non-goals:** pooling/shared rides, scheduling rides in advance, fraud, driver onboarding/KYC
(mention only), food delivery.

## Capacity estimation

Assumptions: 20M trips/day, 1.5M drivers online at peak, driver pings every 4 s.

| Metric               | Calculation                          | Result              |
| -------------------- | ------------------------------------ | ------------------- |
| Avg ride requests    | 20M / 86,400                         | **~230/s**          |
| Peak ride requests   | x5                                   | **~1,200/s**        |
| **Location writes**  | 1.5M / 4 s                           | **~375,000/s**      |
| Ping size            | id + lat/lng + heading + speed + ts  | ~100 B              |
| Location ingress     | 375k x 100 B                         | **~37 MB/s**        |
| In-memory live index | 1.5M drivers x ~100 B                | **~150 MB** (tiny!) |
| Location history     | ~7.5B pings/day during trips x ~50 B | **~375 GB/day**     |
| Trip rows            | 20M x ~2 KB                          | **~40 GB/day**      |

### What the numbers tell us

- **Ride requests are cheap (1k/s). Location updates are brutal (375k/s).** The architecture
  is dominated by the location write path, not the trip path.
- The **live index is small** (~150 MB total). It fits in memory on one machine; we shard
  for _throughput and failure isolation_, not capacity.
- Location history is large and write-once: stream it to Kafka then cold storage; never to
  the transactional database.
- Therefore: **separate stores by access pattern.** Locations in memory, trips in a
  transactional DB, history in a log/columnar store.

## Core entities

`Rider`, `Driver`, `Vehicle`, `Trip`, `TripOffer`, `Payment`, `Rating`, and a non-SQL
`DriverLocation` (live). See [06-data-model-and-trip-state.md](06-data-model-and-trip-state.md).
