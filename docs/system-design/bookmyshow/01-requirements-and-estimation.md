# BookMyShow 01: Requirements and estimation

## Functional requirements

1. **Browse**: pick a city, see movies; pick a movie, see theatres and show timings.
2. **Seat selection**: see a live seat map (available / held / booked) for a show.
3. **Book**: select up to 6 seats, pay, receive a confirmed ticket.
4. **Cancel**: cancel before show start and get a refund.
5. **Notifications**: confirmation (SMS/email/push) and reminders.
6. **Partner side** (theatre owners): create screens, schedule shows, set prices.

## Non-functional requirements

| Property              | Target                                                         | Why                                                         |
| --------------------- | -------------------------------------------------------------- | ----------------------------------------------------------- |
| **No double booking** | Hard guarantee, zero tolerance                                 | A sold seat sold twice means an angry customer at the door. |
| Availability (browse) | 99.99%                                                         | Browsing is the front door; stale data is acceptable.       |
| Availability (book)   | 99.9%                                                          | Better to fail a booking than to corrupt inventory.         |
| Latency               | browse p99 < 200 ms, hold p99 < 300 ms                         |                                                             |
| Consistency           | **Strong** for seat state, **eventual** for catalog and search |                                                             |
| Burst tolerance       | 10–50x spikes at blockbuster ticket release                    | Traffic is violently non-uniform.                           |

**Non-goals** (say them out loud in an interview): recommendations, reviews, F&B ordering,
dynamic pricing ML, fraud scoring. Mention they exist; do not design them.

## Capacity estimation

Assumptions: 20M DAU, 2.5M bookings/day (about 5M tickets), browse:book ratio 100:1.

| Metric                | Calculation                        | Result                                |
| --------------------- | ---------------------------------- | ------------------------------------- |
| Avg booking QPS       | 2.5M / 86,400                      | **~29/s**                             |
| Peak booking QPS      | x10 (evening + weekend)            | **~300/s**                            |
| Browse read QPS       | 100 x booking                      | **~3k/s avg, 30k/s peak**             |
| Hot-show spike        | 50k users on one show page         | **5–10k hold attempts/s on ONE show** |
| Shows/day             | 10k theatres x 4 screens x 5 shows | **200k shows/day**                    |
| `show_seats` rows/day | 200k shows x 200 seats             | **40M rows/day (~4 GB)**              |
| Booking storage       | 2.5M x ~1 KB                       | **~2.5 GB/day, ~0.9 TB/yr**           |

### What the numbers tell us

- **Average load is tiny.** 300 writes/s is trivial for one Postgres primary. The system
  is not hard because of _volume_; it is hard because of _contention_.
- **The hot show is the real problem.** The 5–10k/s spike lands on a few thousand rows.
  Throughput on a single row is limited by lock handling, not CPU, so we reduce lock
  hold time (the seat hold is a single atomic statement; payment happens outside any DB lock).
- **Reads dominate** (100:1). Catalog and seat-map reads go through cache, and the
  seat map may be slightly stale because the _hold_ operation is the real arbiter.
- **Storage is modest**: partition `show_seats` by show date, drop or archive past
  partitions. The hot set is "today and the next ~14 days".

## Core entities

`City → Theatre → Screen → Seat` (physical, static) and `Movie → Show` (scheduled, per
screen) with `ShowSeat` (per show, per seat: the contended row) and
`Booking → BookingSeat → Payment`. Full model in [03-data-model.md](03-data-model.md).
