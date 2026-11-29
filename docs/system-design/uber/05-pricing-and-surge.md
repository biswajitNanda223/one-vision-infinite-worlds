# Uber 05: Pricing and surge

Code: `apps/uber/src/pricing.ts`. Tests: `apps/uber/test/pricing.test.ts`.

## Fare formula

```text
fare = max(minFare, base + perKm x distanceKm + perMin x durationMin) x surge
```

Per-vehicle rate cards (`RATE_CARDS`). All arithmetic is integer minor units, rounded once
at the end.

## Upfront pricing

The rider sees a price **before** requesting. The quote stores `distanceKm`, `durationMin`,
and the **surge multiplier locked at request time**. That promise creates a trap, so
the final fare rule is:

```text
finalFare = min( recomputed(actual km, actual min, locked surge),  1.5 x estimatedFare )
with km = max(actual km, quoted km)
```

- Never exceed 1.5x the promise: riders hate surprise bills (and regulators too).
- Never charge less distance than quoted: avoids gaming by ending early.
- In production the distance comes from **map-matched** GPS breadcrumbs, not raw pings.

## Surge

Surge is a **market-clearing mechanism**: a higher price pulls drivers toward the area
and pushes marginal riders off, restoring balance.

```text
demand = ride requests started in this cell in the last 5 min
supply = available drivers within 3 km
ratio  = demand / max(1, supply)
surge  = 1.0                    if ratio <= 1
         min(3.0, round(1 + 0.5 x (ratio - 1), 1 decimal))   otherwise
```

Properties (all tested):

- No surge while supply covers demand.
- Grows with the ratio, **capped at 3x** (regulatory and brand safety).
- **Decays by itself** as old requests slide out of the window.
- **No divide-by-zero**: supply is floored at 1.

### Production refinements

| Concern                                     | Solution                                                                                                                         |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Flicker (price jumps every second)          | Smooth with an exponential moving average; update every 1–2 min                                                                  |
| Cell edges (a street apart, 2x price)       | Compute on **H3 hex cells** and blend with neighbours                                                                            |
| Compute cost                                | Stream processor (Flink/Kafka Streams) aggregates requests + supply per cell, writes the multiplier to Redis; Pricing just reads |
| Trust                                       | Show a heat-map; cap during emergencies                                                                                          |
| Gaming (drivers go offline to induce surge) | Detect and penalise coordinated log-offs                                                                                         |

### Where state lives

Surge counters are **approximate and ephemeral**: Redis with TTL, per cell. If lost, surge
reads as 1x for a minute. That is acceptable, so no durability is bought for it.
