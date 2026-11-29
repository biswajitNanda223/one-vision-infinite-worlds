# BookMyShow 05: Booking lifecycle, cancellation and notifications

## Booking status

```mermaid
stateDiagram-v2
  [*] --> PENDING: checkout started
  PENDING --> CONFIRMED: payment captured + seats BOOKED
  PENDING --> FAILED: declined / hold expired
  CONFIRMED --> CANCELLED: user cancels before show
```

In the reference code a booking row is created only at `CONFIRMED` (the interesting
failures all happen _before_, and are covered by hold state). A production system
persists `PENDING` first so a crash mid-payment leaves a **trail** to reconcile.

## Transactional outbox (no lost events)

Naive: commit booking to Postgres, then publish `BookingConfirmed` to Kafka. If the
process dies between the two, the user paid and never got a ticket SMS.

```mermaid
flowchart LR
  T[(One DB transaction)] -->|writes| B[bookings row]
  T -->|writes| O[outbox row]
  R[Relay process] -->|polls unpublished| O
  R --> K[[Kafka]]
  R -->|marks published_at| O
  K --> N[Notification]
  K --> S[Search/analytics]
```

Both rows commit or neither does. The relay delivers **at-least-once**, so consumers must
be idempotent (dedupe on `booking_id`). "At least once + idempotent consumers" is
the practical way to get effectively-once.

## Cancellation

1. Verify owner and `show.starts_at > now()`.
2. In one transaction: booking `CANCELLED`, seats `BOOKED → AVAILABLE`, outbox event.
3. Issue refund via gateway **with an idempotency key** derived from the booking id.
4. The refund policy (full/partial by time to show) is a pure function, so unit-test it.

Cancelling twice must be harmless (test: `cancel refunds, frees seats, is idempotent`).

## Reconciliation (the safety net)

Distributed systems fail in the gaps. Run these jobs continuously and alert on non-zero:

| Check                                       | Meaning              | Fix                                               |
| ------------------------------------------- | -------------------- | ------------------------------------------------- |
| Payment `CAPTURED`, no `CONFIRMED` booking  | Charged, no ticket   | Complete booking if seats still held, else refund |
| Booking `CONFIRMED`, payment not `CAPTURED` | Ticket without money | Investigate / cancel                              |
| `HELD` seat past expiry with no live hold   | Janitor lag          | Release                                           |
| Gateway webhook for unknown payment         | Lost callback        | Re-query gateway                                  |

**Webhooks are the source of truth for payment outcome.** The synchronous gateway response
can be lost; the async webhook arrives later. Treat both as inputs to one idempotent
state transition.

## Notifications

Consume `BookingConfirmed` from Kafka, render the ticket, send SMS/email/push, store the
PDF/QR in S3. Retry with backoff; dead-letter after N attempts. The booking never waits
on this, so a failed SMS provider cannot block sales.
