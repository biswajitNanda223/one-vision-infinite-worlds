-- BookMyShow service schema. Applied by db/migrate.ts (tracked in schema_migrations).
--
-- Service boundary: there is intentionally NO `users` table and no FK to one. Users are
-- owned by the User service (database-per-service); we store the opaque user id only.

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ---------- Catalog (read-mostly; cached + replicated) ----------

CREATE TABLE cities (
  id    TEXT PRIMARY KEY,
  name  TEXT NOT NULL UNIQUE,
  tz    TEXT NOT NULL
);

CREATE TABLE movies (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  language      TEXT NOT NULL,
  duration_min  INT  NOT NULL CHECK (duration_min > 0),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE theatres (
  id          TEXT PRIMARY KEY,
  city_id     TEXT NOT NULL REFERENCES cities(id),
  name        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX theatres_city_idx ON theatres (city_id);

CREATE TABLE screens (
  id          TEXT PRIMARY KEY,
  theatre_id  TEXT NOT NULL REFERENCES theatres(id),
  name        TEXT NOT NULL,
  UNIQUE (theatre_id, name)
);

-- Physical layout. `seat_id` is the human label ("A1"), unique within a screen.
CREATE TABLE seats (
  screen_id  TEXT NOT NULL REFERENCES screens(id),
  seat_id    TEXT NOT NULL,
  row_label  TEXT NOT NULL,
  seat_no    INT  NOT NULL,
  category   TEXT NOT NULL CHECK (category IN ('RECLINER','PREMIUM','EXECUTIVE','NORMAL')),
  PRIMARY KEY (screen_id, seat_id)
);

CREATE TABLE shows (
  id          TEXT PRIMARY KEY,
  movie_id    TEXT NOT NULL REFERENCES movies(id),
  screen_id   TEXT NOT NULL REFERENCES screens(id),
  starts_at   TIMESTAMPTZ NOT NULL,
  ends_at     TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  -- A screen cannot run two overlapping shows. Enforced by the database.
  EXCLUDE USING gist (screen_id WITH =, tstzrange(starts_at, ends_at) WITH &&)
);
CREATE INDEX shows_movie_start_idx ON shows (movie_id, starts_at);

CREATE TABLE show_prices (
  show_id   TEXT NOT NULL REFERENCES shows(id),
  category  TEXT NOT NULL,
  amount    BIGINT NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (show_id, category)
);

-- ---------- Inventory (the hot, contended tables) ----------

-- One row per (show, seat). The primary key is the unit of contention.
CREATE TABLE show_seats (
  show_id          TEXT NOT NULL REFERENCES shows(id),
  seat_id          TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'AVAILABLE'
                   CHECK (status IN ('AVAILABLE','HELD','BOOKED')),
  hold_id          TEXT,
  hold_user_id     TEXT,
  hold_expires_at  TIMESTAMPTZ,
  booking_id       TEXT,
  version          BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (show_id, seat_id),
  CHECK (status <> 'HELD'   OR (hold_id IS NOT NULL AND hold_expires_at IS NOT NULL)),
  CHECK (status <> 'BOOKED' OR booking_id IS NOT NULL)
);

-- A hold is the user's reservation intent: it is what payment and expiry operate on.
CREATE TABLE holds (
  id          TEXT PRIMARY KEY,
  show_id     TEXT NOT NULL REFERENCES shows(id),
  user_id     TEXT NOT NULL,
  seat_ids    TEXT[] NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('ACTIVE','PAYING','CONFIRMED','RELEASED','EXPIRED')),
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Janitor: find lapsed holds without scanning the table.
CREATE INDEX holds_expiry_idx ON holds (expires_at) WHERE status = 'ACTIVE';

-- ---------- Bookings & payments ----------

CREATE TABLE bookings (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL,
  show_id          TEXT NOT NULL REFERENCES shows(id),
  hold_id          TEXT NOT NULL UNIQUE REFERENCES holds(id),
  amount           BIGINT NOT NULL CHECK (amount >= 0),
  status           TEXT NOT NULL CHECK (status IN ('CONFIRMED','CANCELLED')),
  payment_ref      TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Same user + same key => same booking. The retry / double-click guard.
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX bookings_user_idx ON bookings (user_id, created_at DESC);

CREATE TABLE booking_seats (
  booking_id  TEXT NOT NULL REFERENCES bookings(id),
  show_id     TEXT NOT NULL,
  seat_id     TEXT NOT NULL,
  price       BIGINT NOT NULL,
  PRIMARY KEY (booking_id, seat_id),
  FOREIGN KEY (show_id, seat_id) REFERENCES show_seats (show_id, seat_id)
);

CREATE TABLE payments (
  id               TEXT PRIMARY KEY,           -- gateway payment reference
  booking_id       TEXT NOT NULL REFERENCES bookings(id),
  amount           BIGINT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('CAPTURED','REFUND_PENDING','REFUNDED')),
  idempotency_key  TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Transactional outbox: written in the SAME transaction as the booking change and
-- relayed to Kafka, so "state changed" and "event published" cannot diverge.
CREATE TABLE outbox (
  id            BIGSERIAL PRIMARY KEY,
  aggregate     TEXT NOT NULL,
  aggregate_id  TEXT NOT NULL,
  type          TEXT NOT NULL,
  payload       JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at  TIMESTAMPTZ
);
CREATE INDEX outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;
