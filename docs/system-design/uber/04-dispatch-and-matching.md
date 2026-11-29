# Uber 04: Dispatch and matching (the heart of the design)

> **The problem:** pick a driver for a rider so that (a) the driver is actually
> available, (b) no driver is offered two trips, (c) a silent driver does not stall the
> rider, and (d) the whole thing is fast.

Code: `apps/uber/src/ride-service.ts`, `trip-state.ts`. Tests: `apps/uber/test/ride-service.test.ts`.

## Algorithm: sequential offers

```mermaid
flowchart TD
  A[Rider requests trip] --> B[Query nearby available drivers, nearest first]
  B --> C{Any candidate?}
  C -- no --> W[Wait: tick retries every ~1s until matchTimeout]
  W -->|timeout| NF[NO_DRIVERS_FOUND]
  C -- yes --> D[Claim driver: AVAILABLE -> OFFERED, remove from index]
  D --> E[Push offer, 15 s TTL]
  E --> F{Response}
  F -- accept --> G[Driver ON_TRIP, trip DRIVER_ASSIGNED]
  F -- decline --> H[Driver back to AVAILABLE, add to declined list]
  F -- timeout --> H
  H --> B
```

### The two invariants that matter

1. **A driver holds at most one outstanding offer.** The moment a driver is offered,
   they flip `AVAILABLE → OFFERED` and leave the "available" index, so a concurrent request for
   another rider cannot pick them. This is the same idea as BookMyShow's seat hold:
   **claim first, then ask.** (Test: `two simultaneous requests never get the same driver`.)
2. **A trip has at most one live offer**, with an `expiresAt`. Only the offered driver can
   accept, and not after it expires (`acceptOffer` checks both).

In production, "claim" is a conditional write (Redis `SET driver:{id}:state OFFERED NX`, or
`UPDATE drivers SET status='OFFERED' WHERE id=$1 AND status='AVAILABLE'`) so two dispatch
workers racing for one driver resolve to a single winner.

### Timeouts without threads

Each trip stores `offer.expiresAt`. A heartbeat (`tick()` every ~1 s, a scheduler in
production) finds expired offers, returns the driver to the pool, and offers the next
candidate. Because time comes from an injected `Clock`, tests advance it deterministically
(`an unanswered offer times out via tick()`).

## Choosing _which_ driver

The reference ranks by straight-line distance. Real systems rank by a scored mix:

| Signal                                          | Why                                        |
| ----------------------------------------------- | ------------------------------------------ |
| **ETA by road** (not straight line)             | A driver 300 m away across a river is far. |
| Driver heading / on a trip ending nearby        | "Chained" trips cut idle time.             |
| Acceptance rate, rating                         | Fewer wasted offers.                       |
| Fairness / time since last trip                 | Keeps drivers on the platform.             |
| Vehicle type, accessibility, destination filter | Hard constraints.                          |

## Sequential vs broadcast vs batched matching

| Strategy                                                        | Pros                                                                                                                            | Cons                                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| **Sequential** (used)                                           | Simple, no contention, no "already taken"                                                                                       | Slower if early drivers ignore                                    |
| **Broadcast to top-N, first accept wins**                       | Fast                                                                                                                            | Many drivers see offers they lose; needs an atomic "first accept" |
| **Batch / global optimisation** (Uber's real approach at scale) | Collects requests and drivers every ~2 s and solves an assignment problem (Hungarian/min-cost flow), reducing total pickup time | Adds a small batching delay; more complex                         |

Batching matters when supply is tight: greedy "nearest driver per rider" can give rider A a driver
who would have been rider B's _only_ option. Solving globally is better for everyone.

## Trip state machine

```mermaid
stateDiagram-v2
  [*] --> MATCHING
  MATCHING --> DRIVER_ASSIGNED: accept
  MATCHING --> NO_DRIVERS_FOUND: timeout
  MATCHING --> CANCELLED: rider cancels
  DRIVER_ASSIGNED --> ARRIVED
  DRIVER_ASSIGNED --> CANCELLED
  ARRIVED --> IN_PROGRESS: start
  ARRIVED --> CANCELLED
  IN_PROGRESS --> COMPLETED
  COMPLETED --> [*]
```

Implemented as a **transition table** (`trip-state.ts`); every status change goes through
`assertTransition`. Impossible jumps (`COMPLETED → IN_PROGRESS`, cancel mid-ride) throw
`CONFLICT`. Persist each transition in an append-only `trip_status_events` table and bump a
`version` column so concurrent updates are detected (optimistic concurrency).

## Cancellation rules

- Cancel in `MATCHING`: free, releases the offered driver.
- After assignment: allowed, with a fee after a grace period (policy as a pure function).
- Not allowed `IN_PROGRESS`: handled by dispute/support flows instead.
- Driver cancel: trip returns to `MATCHING` in production (re-dispatch with priority); the
  reference simply cancels.

## Edge cases to mention

- Driver app crashes after accept: heartbeat loss while `DRIVER_ASSIGNED` triggers re-dispatch.
- Rider requests twice: one active trip per rider, enforced by a partial unique index.
- Driver accepts at the last millisecond: the accept is a conditional write; expired means rejected.
- Rider and driver cancel simultaneously: the state machine + `version` makes one win.
