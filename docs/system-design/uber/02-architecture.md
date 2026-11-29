# Uber 02: Architecture and API

## High-level design

```mermaid
flowchart TB
  RA[Rider app] --> GW[API Gateway]
  DA[Driver app] -->|"location ping / 4s"| LG[Location Gateway<br/>WebSocket / UDP-like, stateless]
  DA --> GW
  GW --> TRIP[Trip Service]
  GW --> PRICE[Pricing Service]
  LG -->|batch + publish| K[[Kafka: driver-locations]]
  K --> LOC[Location Service<br/>in-memory geo index<br/>sharded by cell]
  K --> HIST[(Location history<br/>Cassandra / S3)]
  K --> SURGE[Surge Calculator]
  TRIP --> DISP[Dispatch / Matching Service]
  DISP --> LOC
  DISP --> ETA[ETA Service<br/>maps + traffic]
  DISP -->|offer| PUSH[Notification Gateway<br/>push + WebSocket]
  PUSH --> DA
  PUSH --> RA
  TRIP --> DB[(Trip DB<br/>Postgres sharded by city)]
  TRIP --> PAY[Payment Service]
  PRICE --> SURGE
  TRIP -->|events| K2[[Kafka: trip-events]]
  K2 --> ANALYTICS[Analytics / ML / Fraud]
```

### Services

| Service              | Job                                                       | State                             | Scale by                       |
| -------------------- | --------------------------------------------------------- | --------------------------------- | ------------------------------ |
| **Location Gateway** | Terminate millions of driver connections, validate, batch | Stateless                         | Connections; add nodes         |
| **Location Service** | Live geospatial index; answer "who is near X"             | In-memory, rebuildable from Kafka | **Geo cell** (shard by region) |
| **Dispatch**         | Choose and offer drivers, handle accept/decline/timeout   | Trip-scoped, in DB/Redis          | City                           |
| **Trip Service**     | Source of truth for the trip state machine                | Postgres                          | City / `trip_id`               |
| **Pricing**          | Quote, surge, final fare                                  | Surge counters in Redis           | City                           |
| **ETA**              | Road-network travel time                                  | Graph + live traffic              | Region                         |
| **Payment**          | Charge after completion                                   | Own DB                            | Stateless                      |

> **Cell-based architecture.** All services for a city/region form an independent "cell".
> A failure in Mumbai cannot affect London, and each cell is sized to its own load.
> This is the dominant scaling and blast-radius strategy for Uber-like systems.

## Request flow

```mermaid
sequenceDiagram
  participant R as Rider app
  participant T as Trip Service
  participant D as Dispatch
  participant L as Location Service
  participant Dr as Driver app
  R->>T: POST /quotes
  T-->>R: fare + surge (locked)
  R->>T: POST /trips
  T->>D: request(trip)
  D->>L: nearby(pickup, 5 km, type)
  L-->>D: candidates sorted by distance
  D->>Dr: OFFER (push) - 15 s to accept
  alt accepted
    Dr->>T: accept
    T-->>R: DRIVER_ASSIGNED + live location
  else declined / timeout
    D->>L: next candidate
  end
  Dr->>T: arrive, start
  Dr->>T: complete
  T-->>R: final fare, receipt
```

## API

| Method & path                                    | Caller | Notes                                                              |
| ------------------------------------------------ | ------ | ------------------------------------------------------------------ |
| `POST /quotes`                                   | Rider  | Distance, duration, surge, estimated fare                          |
| `POST /trips`                                    | Rider  | Creates trip and starts matching. One active trip per rider        |
| `GET /trips/{id}`                                | Rider  | Trip + live driver location (client polls, or better: WebSocket)   |
| `POST /trips/{id}/cancel`                        | Rider  | Allowed until `IN_PROGRESS`                                        |
| `POST /drivers/{id}/online` / `offline`          | Driver |                                                                    |
| `POST /drivers/{id}/location`                    | Driver | Highest QPS endpoint. In production a streaming protocol, not REST |
| `POST /trips/{id}/accept` / `decline`            | Driver | Only the currently-offered driver may accept                       |
| `POST /trips/{id}/arrive` / `start` / `complete` | Driver | State machine enforces order                                       |

### Push vs poll

Riders need the driver's moving dot. Polling 20M trips every 2 s would be 10M req/s. Use
**WebSocket / SSE** push, with a gateway layer that maps `trip_id → connection`. The
reference code exposes `GET /trips/{id}` for simplicity; the architecture note is that
production pushes deltas.

## Key decisions

| Decision                                   | Alternative              | Why                                                                                           |
| ------------------------------------------ | ------------------------ | --------------------------------------------------------------------------------------------- |
| Live locations in memory                   | Write every ping to a DB | 375k writes/s of data we only need _now_; a DB is the wrong tool.                             |
| Kafka between gateway and index            | Direct gateway to index  | Decouples bursts, lets history/surge/ML consume the same stream, makes the index rebuildable. |
| Offer to one driver at a time (sequential) | Broadcast to many        | No wasted driver attention or "ride already taken" frustration; costs a few seconds.          |
| Shard by geography                         | Shard by user id         | Queries are spatial; a rider needs drivers _near them_.                                       |
