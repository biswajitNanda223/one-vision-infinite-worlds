# BookMyShow 04: Seat locking (the heart of the design)

> **The problem:** 50,000 people open the same show at the same moment. 4,000 of them click
> seat **F7**. Exactly one must get it, the others must find out immediately, and nobody
> may be charged for a seat they do not receive.

Everything else in BookMyShow is plumbing around this.

## The seat state machine

```mermaid
stateDiagram-v2
  [*] --> AVAILABLE
  AVAILABLE --> HELD: hold(seats) [atomic, all-or-nothing]
  HELD --> AVAILABLE: TTL expires / user abandons / payment fails
  HELD --> HELD: beginPayment (TTL extended: payment grace)
  HELD --> BOOKED: confirm (payment captured)
  BOOKED --> AVAILABLE: cancel + refund
```

Code: `apps/bookmyshow/src/inventory.ts`. Tests: `apps/bookmyshow/test/inventory.test.ts`.

## Wrong answers first (and why they fail)

### 1. Check then update

```text
seat = SELECT * FROM show_seats WHERE ... ;     -- A: available
if seat.status == 'AVAILABLE':                  -- B ALSO sees available here
    UPDATE show_seats SET status='BOOKED' ...   -- both succeed. Double booking.
```

A _read-modify-write race_. The gap between the check and the write is where the
bug lives. Never leave a gap.

### 2. Hold a database lock while the user pays

`SELECT ... FOR UPDATE`, then wait for the user to enter their card (2–5 minutes).
Thousands of long transactions exhaust the connection pool and the whole shard stops.
**A lock must live for milliseconds, never for human time.**

### 3. A global distributed lock per show

Serialises every buyer of a popular show through one lock. Correct but slow, and adds a
failure mode (lock service down means nobody books).

## The right answer: conditional write + expiring reservation

Make **the condition and the write one atomic step**, and represent "reserved while the user pays"
as _data with an expiry_ instead of a held lock. This is the actual code in
`apps/bookmyshow/src/pg/pg-inventory.ts`:

```sql
BEGIN;
-- 1. Lock exactly the seats we can take, in a FIXED ORDER. The availability test is part of
--    the locking query, so a loser that was waiting on the lock re-checks it after wake-up.
SELECT seat_id FROM show_seats
 WHERE show_id = $1 AND seat_id = ANY($2)
   AND (status = 'AVAILABLE' OR (status = 'HELD' AND hold_expires_at <= $3))  -- expired = free
 ORDER BY seat_id
   FOR UPDATE;
-- 2. rowCount <> number of requested seats  =>  ROLLBACK, return 409 (all or nothing)
-- 3. Otherwise claim them and record the hold, still inside the same transaction:
UPDATE show_seats SET status='HELD', hold_id=$4, hold_user_id=$5, hold_expires_at=$6,
                      version = version + 1
 WHERE show_id = $1 AND seat_id = ANY($2);
INSERT INTO holds (id, show_id, user_id, seat_ids, status, expires_at) VALUES (...);
COMMIT;
```

- The `WHERE` clause _is_ the check. Two buyers of F7 both reach the `FOR UPDATE`; the database lets
  one through and makes the other **wait for that row lock**. When the first commits, Postgres
  re-evaluates the second's `WHERE` against the new row (now `HELD`), finds nothing, and the second
  gets `409`. There is no gap between check and write.
- **All-or-nothing:** if only 3 of 4 seats matched, we roll back and the user sees "some seats were
  just taken" instead of a broken partial hold.
- **Expiry is part of the predicate.** An abandoned hold becomes buyable the instant
  `hold_expires_at` passes. **Correctness never depends on a background job**; the janitor
  (`sweepExpired`) only keeps data tidy. This is called _lazy expiry_.
- Locks live for a few milliseconds (one short transaction), never for human payment time.

### Avoiding deadlocks

User 1 wants `[A1, A2]`, user 2 wants `[A2, A1]`. If seats were locked one by one in
request order, each could hold one and wait for the other. Two defences:

1. **Single statement** (above): the database locks the matching rows in one pass.
2. If you must loop, **sort the seat ids** so everyone locks in the same global order.

The reference implementation is deadlock-free because the check and write for _all_
seats happen without yielding. See the test "overlapping multi-seat requests never
partially succeed".

## Payment: the dangerous gap

After the hold, the user pays. Three things can go wrong:

| Failure                                                                               | Handling                                                                                                                                            |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Hold expires during payment.** User is charged for a seat now sold to someone else. | `beginPayment` **freezes** the hold: status `PAYING`, expiry pushed out by a grace window (2 min). Nobody can steal it while the gateway call runs. |
| **Payment declined.**                                                                 | Release the hold immediately so others can buy.                                                                                                     |
| **Charge succeeds but confirming the seat fails** (crash, DB blip).                   | Compensating **refund**, plus a reconciliation job that finds `CAPTURED` payments with no `CONFIRMED` booking.                                      |

This is a tiny **saga**: a chain of local steps, each with a compensation, instead of a
distributed transaction across your DB and a third-party gateway (impossible to make
atomic).

```mermaid
sequenceDiagram
  participant S as Booking
  participant I as Inventory
  participant G as Gateway
  S->>I: beginPayment(hold)  (freeze)
  S->>G: charge(idempotency key)
  alt declined
    S->>I: release(hold)
  else captured
    S->>I: confirm(hold -> BOOKED)
    alt confirm fails
      S->>G: refund (compensation)
    end
  end
```

## Idempotency end to end

- Client sends `Idempotency-Key` on `POST /bookings`.
- DB: `UNIQUE (user_id, idempotency_key)`.
- Gateway: the same key is forwarded, so the gateway also dedupes.
- Code stores the **in-flight promise** by key, so three concurrent retries coalesce into
  _one_ charge. Test: "retrying checkout with the same idempotency key charges exactly once".

## Three implementations, one contract

`SeatInventory` (`src/inventory.ts`) is a port. Three implementations satisfy the **same 13-test
contract suite** (`test/inventory.contract.test.ts`), which runs against all of them:

|                                   | **In-memory**                                      | **Postgres** (default)                        | **Redis + Lua** (hot shows)                             |
| --------------------------------- | -------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------- |
| Atomicity                         | No `await` in the critical section (single thread) | Ordered `FOR UPDATE` locks in one transaction | A Lua script runs atomically (Redis is single-threaded) |
| TTL                               | lazy expiry                                        | `hold_expires_at`, lazy expiry                | per-seat expiry stored in the cell, lazy expiry         |
| Durability                        | none (tests/demo)                                  | durable, system of record                     | needs Postgres as final authority in production         |
| Measured here, 50-way concurrency | ~260k holds/s                                      | ~3.5k holds/s                                 | ~83k holds/s                                            |
| Complexity                        | trivial                                            | low                                           | higher: two systems, recovery on Redis loss             |

Numbers are from this repo's benchmark on a 4-core sandbox with Postgres and Redis on the same
machine; see [benchmarks](../benchmarks.md) for what they do and do not mean.

The Redis variant (`src/redis/scripts.ts`) stores each seat as a hash field
(`H|<holdId>|<expiresAt>` or `B|<bookingId>`) and the hold script is, in essence:

```lua
for each requested seat: if it is BOOKED, or HELD with expiry > now  ->  return CONFLICT
for each requested seat: HSET inv <seat> 'H|<holdId>|<expiresAt>'
```

Both loops run inside one script, so no other client can interleave. Start with Postgres: it is
durable and plenty fast for 300 bookings/s. Add the Redis tier only when measurements show one show
saturating its shard. Redis loss then means "holds forgotten", which is safe because confirm is
checked against Postgres; the worst case is a user being told their seat is gone.

### How we know the tests would catch a real bug

We removed `FOR UPDATE` from the Postgres hold (re-creating the classic race) and re-ran the suite:
the "50 users racing" and "40 random overlapping requests" tests **failed** with double grants. A
test suite you have never seen fail is not evidence. (Mutation check; the real code is restored.)

## Surviving the blockbuster spike

1. **Virtual waiting room / queue** in front of the show page. Admit N users/s, so the
   system sees a smooth stream instead of a cliff.
2. **Cache the seat map** (2–5 s). 50k pollers do not hit the database.
3. **Push** seat changes over WebSocket/SSE instead of polling. Only _deltas_ for the
   show the user is viewing.
4. **Fail fast on conflict.** A `409` costs the DB almost nothing; the client re-renders.
5. **Rate-limit per user/device** to blunt bots and scalpers.
6. **Shard by `show_id`**, so a hot show only hurts its own shard.

## What the tests prove

| Claim                 | Test                                                                              |
| --------------------- | --------------------------------------------------------------------------------- |
| 50 racers, one winner | `two users racing for the same seat: exactly one wins`                            |
| All or nothing        | `hold is all-or-nothing...`                                                       |
| No deadlock/partial   | `overlapping multi-seat requests never partially succeed`                         |
| Lazy expiry           | `an expired hold behaves as AVAILABLE immediately, with no sweeper`               |
| Payment freeze        | `beginPayment freezes a hold so it cannot expire mid-payment`                     |
| End-to-end race       | `10 users fight for the same seat through the full flow: one booking, one charge` |
