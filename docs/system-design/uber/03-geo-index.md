# Uber 03: The geospatial index

> **The problem:** 1.5M drivers move constantly. For each ride request, find the nearest
> available drivers within ~5 km, in a few milliseconds.

Code: `apps/uber/src/location-index.ts` (+ `libs/geo`). Tests: `apps/uber/test/location-index.test.ts`.

## Why not a SQL query?

```sql
SELECT id FROM drivers
 WHERE lat BETWEEN :lat-0.05 AND :lat+0.05 AND lng BETWEEN :lng-0.05 AND :lng+0.05;
```

A B-tree index handles _one_ dimension. Two range conditions can use the index for only
one of them, leaving a large scan for the other. And 375k updates/s would hammer the index.
We need an index designed for **2-D proximity** and **constant churn**.

## Options

| Structure                    | Idea                                                          | Update cost           | Notes                                                                                                            |
| ---------------------------- | ------------------------------------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **Geohash grid**             | Interleave lat/lng bits into a string; shared prefix = nearby | O(1)                  | Simple, prefix-friendly, works in Redis/SQL. Cells are rectangles; edge effects. **Used in the reference code.** |
| **H3 hexagons** (Uber's own) | Hex grid, uniform neighbour distance                          | O(1)                  | Hexes have equidistant neighbours: better for k-ring and surge maps.                                             |
| **Quadtree**                 | Recursively split dense areas                                 | O(log n), rebalancing | Adapts to density; awkward under constant movement.                                                              |
| **Redis GEO**                | Sorted set keyed by geohash                                   | O(log n)              | Zero build effort; `GEOSEARCH` built in. Good first production step.                                             |
| **S2** (Google)              | Cube-projected cells                                          | O(1)                  | Excellent but heavier.                                                                                           |

All "grid" variants share one trick: **turn 2-D proximity into key lookups on a small set of cells.**

## Geohash in 60 seconds

Alternately halve the longitude range and latitude range, recording `0` (lower half) or
`1` (upper half), then base-32 encode every 5 bits.

| Precision | Cell size            | Use                               |
| --------- | -------------------- | --------------------------------- |
| 4         | ~39 km x 20 km       | region                            |
| **5**     | **~4.9 km x 4.9 km** | **dispatch cell (what we index)** |
| 6         | ~1.2 km x 0.6 km     | pickup-zone / surge heatmap       |
| 7         | ~150 m x 150 m       | street level                      |

Points sharing a prefix are near each other, so a cell id is a perfect **bucket key**.

## The index structure

```text
cells:   geohash5 -> Set<driverId>
drivers: driverId -> { location, vehicleType, available, cell }
```

- **Move a driver:** compute new cell. If changed, remove from old bucket and add to new:
  **O(1)**, a few hundred nanoseconds. This is why a memory-resident grid beats a database.
- **Go busy/offline:** flip `available` or delete.

## The search algorithm (and the classic bug)

```text
nearby(origin, radius):
   cells = cellsCovering(origin, radius)       # origin's cell + rings of neighbours
   candidates = union of drivers in cells
   keep those with haversine(origin, d) <= radius
   sort by distance, take top K
```

**The border bug.** If you only search the rider's _own_ cell, a driver 30 m away but across a
cell border is invisible. Always search the cell **and its 8 neighbours**, and more rings when
`radius` exceeds the cell size. `cellsCovering` computes `rings = ceil(radius / minCellSide)`.

The cell filter is only a _coarse_ prefilter. The **exact haversine distance check** is
the real filter, because the 3x3 block is a square and the radius is a circle.

The test `a driver just across a cell border is still found` cross-checks the index
against brute force on 400 random drivers x 20 random queries; they must agree exactly.

## Staleness and liveness

- A ping every ~4 s. Treat a driver as **gone** if no ping for ~15 s (app killed, tunnel,
  phone died). In Redis: a heartbeat key with TTL; in-memory: a periodic sweep.
- Sending _every_ ping to _every_ viewer is wasteful. Throttle by movement (> ~10 m) and
  smooth on the client.
- GPS noise: snap to roads (map matching) before using for ETA or billing.

## Sharding the index

The index is only ~150 MB globally, so the reason to shard is **write throughput and
blast radius**:

1. Shard by **region/city**: one Location Service cell per metro.
2. Within a hot metro, shard by **geohash prefix** (e.g. first 4 chars). Neighbouring
   cells across a shard boundary mean a query may fan out to 2–4 shards. The cost is
   acceptable because queries are tiny.
3. Rebuild is cheap: replay the last ~30 s of the Kafka `driver-locations` topic.
   The index is a **cache of a stream**, not a source of truth, so losing a node is a blip.

## Two implementations, one port

`DriverIndex` (`apps/uber/src/location-index.ts`) is async because the production version does
network I/O. Both implementations pass the same contract tests:

|               | **In-memory grid**                                                                        | **Redis GEO**                                                                         |
| ------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Update        | O(1) bucket move                                                                          | `GEOADD` into a sorted set, O(log N)                                                  |
| Search        | scan covering cells, prune cells whose nearest edge is outside the radius, exact distance | server-side `GEOSEARCH ... BYRADIUS ... ASC COUNT n`                                  |
| Busy driver   | stays in the map with `available=false`                                                   | **removed** from the GEO set (`ZREM`) and re-added on release, by one atomic Lua step |
| Liveness      | `evictStale` scans last-seen                                                              | `evictStale` scans a `seen` sorted set                                                |
| Measured here | ~690k pings/s, ~4.8k queries/s per core                                                   | ~34k pings/s, ~7.6k queries/s                                                         |

Two details worth knowing:

1. **Cell pruning matters.** A 5 km query covers a 5x5 block of ~4.9 km cells (about 24 km across) but
   the search area is a circle. Skipping cells whose nearest edge is already beyond the radius, and
   caching the ring expansion per cell, took the in-memory query from ~2.7k/s to ~4.8k/s. Measure
   before assuming the index is the fast part.
2. **Backends disagree at the boundary, by design.** Redis uses an Earth radius of 6372.8 km, ours is
   6371.0 km (about 0.03% apart), so a driver 27 cm inside a 3 km radius is "in" for one and "out" for
   the other. The cross-check test therefore demands certainty only outside a 0.1% band. Never write
   a test that expects two geo implementations to agree to the metre.

## Interview soundbite

"I'd index available drivers in an in-memory geohash or H3 grid sharded by city. A ping is
an O(1) bucket move. A search scans the pickup cell plus neighbour rings, applies an exact
distance filter, and sorts by distance. The index is rebuildable from the Kafka location
stream, so it needs no durability of its own."
