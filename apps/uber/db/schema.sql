-- Uber — reference schema.
-- Split by access pattern:
--   * PostgreSQL (sharded by city/region): durable business entities below.
--   * In-memory geo index (Redis GEO / geohash or H3 shards): LIVE driver locations — NOT in SQL.
--   * Cassandra/Kafka/S3: location history ("breadcrumbs") for trip replay, billing disputes, ML.

CREATE TABLE riders (
  id          TEXT PRIMARY KEY,
  phone       TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  rating_avg  NUMERIC(3,2) NOT NULL DEFAULT 5.00,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE drivers (
  id           TEXT PRIMARY KEY,
  phone        TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('OFFLINE','AVAILABLE','OFFERED','ON_TRIP')),
  rating_avg   NUMERIC(3,2) NOT NULL DEFAULT 5.00,
  kyc_status   TEXT NOT NULL CHECK (kyc_status IN ('PENDING','APPROVED','REJECTED')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE vehicles (
  id            TEXT PRIMARY KEY,
  driver_id     TEXT NOT NULL REFERENCES drivers(id),
  vehicle_type  TEXT NOT NULL CHECK (vehicle_type IN ('AUTO','MINI','SEDAN')),
  plate         TEXT NOT NULL UNIQUE,
  model         TEXT NOT NULL,
  active        BOOLEAN NOT NULL DEFAULT true
);
-- One active vehicle per driver.
CREATE UNIQUE INDEX vehicles_one_active_idx ON vehicles (driver_id) WHERE active;

CREATE TABLE trips (
  id               TEXT PRIMARY KEY,
  rider_id         TEXT NOT NULL REFERENCES riders(id),
  driver_id        TEXT REFERENCES drivers(id),
  vehicle_type     TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN
                     ('MATCHING','DRIVER_ASSIGNED','ARRIVED','IN_PROGRESS',
                      'COMPLETED','CANCELLED','NO_DRIVERS_FOUND')),
  pickup_lat       DOUBLE PRECISION NOT NULL,
  pickup_lng       DOUBLE PRECISION NOT NULL,
  dropoff_lat      DOUBLE PRECISION NOT NULL,
  dropoff_lng      DOUBLE PRECISION NOT NULL,
  pickup_cell      TEXT NOT NULL,                 -- geohash/H3 cell: shard key + analytics
  quoted_distance_km   NUMERIC(8,3) NOT NULL,
  quoted_duration_min  NUMERIC(8,2) NOT NULL,
  surge_multiplier     NUMERIC(3,1) NOT NULL DEFAULT 1.0,
  estimated_fare   BIGINT NOT NULL,
  final_fare       BIGINT,
  traveled_km      NUMERIC(8,3) NOT NULL DEFAULT 0,
  cancel_reason    TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at       TIMESTAMPTZ,
  completed_at     TIMESTAMPTZ,
  version          BIGINT NOT NULL DEFAULT 0,     -- optimistic concurrency on every transition
  CHECK (status NOT IN ('DRIVER_ASSIGNED','ARRIVED','IN_PROGRESS','COMPLETED') OR driver_id IS NOT NULL)
);
-- Invariant enforced by the database, not just by code:
-- a rider has at most ONE active trip, a driver has at most ONE active trip.
CREATE UNIQUE INDEX trips_one_active_per_rider_idx
  ON trips (rider_id) WHERE status IN ('MATCHING','DRIVER_ASSIGNED','ARRIVED','IN_PROGRESS');
CREATE UNIQUE INDEX trips_one_active_per_driver_idx
  ON trips (driver_id) WHERE status IN ('DRIVER_ASSIGNED','ARRIVED','IN_PROGRESS');
CREATE INDEX trips_rider_history_idx ON trips (rider_id, created_at DESC);
CREATE INDEX trips_driver_history_idx ON trips (driver_id, created_at DESC);

-- Every offer ever made: powers acceptance-rate metrics, fairness, debugging "why that driver?".
CREATE TABLE trip_offers (
  id          BIGSERIAL PRIMARY KEY,
  trip_id     TEXT NOT NULL REFERENCES trips(id),
  driver_id   TEXT NOT NULL REFERENCES drivers(id),
  offered_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  outcome     TEXT CHECK (outcome IN ('ACCEPTED','DECLINED','TIMED_OUT','CANCELLED')),
  distance_km NUMERIC(8,3) NOT NULL
);
CREATE INDEX trip_offers_trip_idx ON trip_offers (trip_id);

CREATE TABLE trip_status_events (        -- append-only audit log of the state machine
  id          BIGSERIAL PRIMARY KEY,
  trip_id     TEXT NOT NULL REFERENCES trips(id),
  from_status TEXT,
  to_status   TEXT NOT NULL,
  at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE payments (
  id               TEXT PRIMARY KEY,
  trip_id          TEXT NOT NULL REFERENCES trips(id),
  rider_id         TEXT NOT NULL REFERENCES riders(id),
  amount           BIGINT NOT NULL,
  method           TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('INITIATED','CAPTURED','FAILED','REFUNDED')),
  idempotency_key  TEXT NOT NULL UNIQUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE ratings (
  trip_id    TEXT NOT NULL REFERENCES trips(id),
  from_role  TEXT NOT NULL CHECK (from_role IN ('RIDER','DRIVER')),
  stars      SMALLINT NOT NULL CHECK (stars BETWEEN 1 AND 5),
  comment    TEXT,
  PRIMARY KEY (trip_id, from_role)
);

-- ---------- Not SQL: live location (Redis GEO shape, shown for clarity) ----------
--   GEOADD drivers:MINI:<city> <lng> <lat> <driverId>          -- on every ~4s ping
--   GEOSEARCH drivers:MINI:<city> FROMLONLAT <lng> <lat> BYRADIUS 5 km ASC COUNT 10
--   ZREM drivers:MINI:<city> <driverId>                         -- on offline / on-trip
-- A heartbeat key with TTL (SET driver:alive:<id> 1 EX 15) evicts drivers whose app died.
