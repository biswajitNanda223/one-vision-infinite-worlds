# BookMyShow 02: Architecture and API

## High-level design

```mermaid
flowchart LR
  subgraph Clients
    W[Web / Mobile]
  end
  W --> CDN[CDN: posters, static]
  W --> GW[API Gateway<br/>auth, rate-limit, WAF]
  GW --> CAT[Catalog Service<br/>cities, movies, shows]
  GW --> SRCH[Search Service]
  GW --> BKG[Booking Service]
  GW --> USR[User Service]

  CAT --> CACHE[(Redis cache)]
  CAT --> PGR[(Postgres<br/>read replicas)]
  SRCH --> ES[(Elasticsearch)]

  BKG --> INV[Seat Inventory<br/>Postgres primary<br/>+ Redis seat-map cache]
  BKG --> PAY[Payment Service]
  PAY --> PG[Payment Gateway<br/>Razorpay / Stripe]
  BKG -->|outbox| K[[Kafka]]
  K --> NOTIF[Notification Service<br/>SMS, email, push]
  K --> ANA[Analytics / Search indexer]
  K --> EXP[Hold Expiry Worker]
  PG -. webhook .-> PAY
```

### Service responsibilities

| Service          | Owns                                     | Consistency               | Scaling lever                  |
| ---------------- | ---------------------------------------- | ------------------------- | ------------------------------ |
| **Catalog**      | movies, theatres, screens, shows, prices | Eventual                  | Cache + read replicas, CDN     |
| **Search**       | text/geo search over movies and theatres | Eventual (indexer lag ok) | Elasticsearch shards           |
| **Booking**      | seat inventory, holds, bookings          | **Strong**                | Shard by `show_id`             |
| **Payment**      | payment intents, gateway calls, refunds  | Strong (own DB)           | Stateless + idempotency keys   |
| **Notification** | fan-out of confirmations                 | At-least-once             | Consume Kafka, scale consumers |

> **Why split Booking from Catalog?** They have opposite shapes: Catalog is read-heavy and
> tolerant of staleness; Booking is write-contended and must be exact. Different scaling,
> different failure policy, different team. Coupling them forces the strictest requirement
> onto both.

## The booking funnel (two writes, not one)

```mermaid
sequenceDiagram
  participant U as User
  participant B as Booking Service
  participant I as Seat Inventory
  participant P as Payment
  U->>B: GET /shows/{id}/seats
  B-->>U: seat map (cached, may be a few seconds stale)
  U->>B: POST /holds {showId, seatIds}
  B->>I: atomic hold (all-or-nothing, TTL 5 min)
  I-->>B: hold_id OR 409 conflict
  B-->>U: 201 hold + expiresAt + price
  U->>B: POST /bookings {holdId, paymentToken} + Idempotency-Key
  B->>I: beginPayment(hold) freeze TTL
  B->>P: charge(idempotency key)
  P-->>B: captured
  B->>I: confirm(hold -> BOOKED)
  B-->>U: 201 CONFIRMED
```

Splitting "hold" from "book" is the single most important design move. A user needs
several minutes to type a card number. We cannot hold a database lock that long, but we
_can_ record "these seats are reserved until 12:05" in a row, which is a short atomic
write. Everyone else sees those seats as unavailable. See [04-seat-locking.md](04-seat-locking.md).

## API

Auth is a bearer token resolved at the gateway; the reference code uses an `x-user-id` header.

| Method & path                               | Purpose                          | Notes                                 |
| ------------------------------------------- | -------------------------------- | ------------------------------------- |
| `GET /cities/{city}/movies/{movieId}/shows` | Browse shows                     | Cacheable (CDN/Redis, TTL 30–60 s)    |
| `GET /shows/{showId}/seats`                 | Seat map                         | Cached 2–5 s; never authoritative     |
| `POST /holds`                               | Lock seats `{showId, seatIds[]}` | `201` or `409` if any seat is taken   |
| `POST /bookings`                            | Pay `{holdId, paymentToken}`     | **Requires `Idempotency-Key` header** |
| `GET /bookings/{id}`                        | Fetch ticket                     | Owner only                            |
| `DELETE /bookings/{id}`                     | Cancel + refund                  | Only before show start; idempotent    |

### Why idempotency keys are non-negotiable

Mobile networks drop responses. The client retries `POST /bookings` after a timeout while
the first request is still running. Without a key we charge twice. With a key
(`UNIQUE (user_id, idempotency_key)` in SQL; an in-flight-promise map in the reference
code), the retry returns the _same_ booking. Tested in
`apps/bookmyshow/test/booking.test.ts` ("retrying checkout ... charges exactly once").

## Search and catalog read path

1. Client hits the CDN for static assets, API for dynamic data.
2. Catalog Service checks Redis (`shows:{city}:{movie}:{date}`), then a read replica.
3. Writes by partners invalidate the affected keys (event over Kafka).
4. Search is a separate Elasticsearch index fed from Kafka, so a slow index never
   slows booking.

## Key decisions

| Decision               | Alternative             | Why we chose this                                                          |
| ---------------------- | ----------------------- | -------------------------------------------------------------------------- |
| Postgres for inventory | Cassandra / DynamoDB    | We need multi-row atomic all-or-nothing holds and constraints.             |
| Hold-then-pay          | Pay-then-assign         | Paying first then discovering the seat is gone means refunds. Terrible UX. |
| Seat map via cache     | Always query primary    | Reads are 100x writes; the hold is the authority anyway.                   |
| Outbox + Kafka         | Dual-write DB and Kafka | Dual-write can confirm a booking and lose the event (or the reverse).      |
