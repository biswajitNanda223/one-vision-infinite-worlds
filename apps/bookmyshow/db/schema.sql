-- BookMyShow — PostgreSQL schema (reference).
-- Money is BIGINT minor units. Every table has created_at. Ids are text with a
-- type prefix (usr_, mov_, shw_, bkg_ ...) so logs are self-describing.

CREATE TABLE users (
  id          TEXT PRIMARY KEY,
  phone       TEXT NOT NULL UNIQUE,
  email       TEXT UNIQUE,
  name        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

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
  certificate   TEXT,
  release_date  DATE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE theatres (
  id          TEXT PRIMARY KEY,
  city_id     TEXT NOT NULL REFERENCES cities(id),
  name        TEXT NOT NULL,
  address     TEXT NOT NULL,
  lat         DOUBLE PRECISION,
  lng         DOUBLE PRECISION,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX theatres_city_idx ON theatres (city_id);

CREATE TABLE screens (
  id          TEXT PRIMARY KEY,
  theatre_id  TEXT NOT NULL REFERENCES theatres(id),
  name        TEXT NOT NULL,
  UNIQUE (theatre_id, name)
);

-- Physical seat layout of a screen. Immutable per layout version.
CREATE TABLE seats (
  id         TEXT PRIMARY KEY,
  screen_id  TEXT NOT NULL REFERENCES screens(id),
  row_label  TEXT NOT NULL,
  seat_no    INT  NOT NULL,
  category   TEXT NOT NULL CHECK (category IN ('RECLINER','PREMIUM','EXECUTIVE','NORMAL')),
  UNIQUE (screen_id, row_label, seat_no)
);

CREATE TABLE shows (
  id          TEXT PRIMARY KEY,
  movie_id    TEXT NOT NULL REFERENCES movies(id),
  screen_id   TEXT NOT NULL REFERENCES screens(id),
  starts_at   TIMESTAMPTZ NOT NULL,
  ends_at     TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  -- A screen cannot run two overlapping shows.
  EXCLUDE USING gist (screen_id WITH =, tstzrange(starts_at, ends_at) WITH &&)
);
-- Browse path: "movie M in city C from now" -> join via screens/theatres.
CREATE INDEX shows_movie_start_idx ON shows (movie_id, starts_at);
CREATE INDEX shows_screen_start_idx ON shows (screen_id, starts_at);

-- Price per seat category per show (supports dynamic pricing).
CREATE TABLE show_prices (
  show_id   TEXT NOT NULL REFERENCES shows(id),
  category  TEXT NOT NULL,
  amount    BIGINT NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (show_id, category)
);

-- ---------- Inventory (the hot, contended table) ----------

-- One row per (show, seat), created when the show is scheduled.
-- The PRIMARY KEY is the unit of contention: two buyers can never hold the same row.
CREATE TABLE show_seats (
  show_id          TEXT NOT NULL REFERENCES shows(id),
  seat_id          TEXT NOT NULL REFERENCES seats(id),
  status           TEXT NOT NULL DEFAULT 'AVAILABLE'
                   CHECK (status IN ('AVAILABLE','HELD','BOOKED')),
  hold_id          TEXT,
  hold_user_id     TEXT REFERENCES users(id),
  hold_expires_at  TIMESTAMPTZ,
  booking_id       TEXT,
  version          BIGINT NOT NULL DEFAULT 0,        -- optimistic-lock / change feed
  PRIMARY KEY (show_id, seat_id),
  CHECK (status <> 'HELD'   OR (hold_id IS NOT NULL AND hold_expires_at IS NOT NULL)),
  CHECK (status <> 'BOOKED' OR booking_id IS NOT NULL)
);
-- Seat-map read: all seats of one show (PK prefix) is already covered.
-- Janitor: find lapsed holds cheaply.
CREATE INDEX show_seats_hold_expiry_idx ON show_seats (hold_expires_at) WHERE status = 'HELD';

-- ---------- Bookings & payments ----------

CREATE TABLE bookings (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id),
  show_id          TEXT NOT NULL REFERENCES shows(id),
  amount           BIGINT NOT NULL CHECK (amount >= 0),
  status           TEXT NOT NULL CHECK (status IN ('PENDING','CONFIRMED','CANCELLED','FAILED')),
  idempotency_key  TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Same user + same key => same booking. This is the double-click/retry guard.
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
  id               TEXT PRIMARY KEY,
  booking_id       TEXT NOT NULL REFERENCES bookings(id),
  gateway_ref      TEXT,
  amount           BIGINT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('INITIATED','CAPTURED','FAILED','REFUNDED')),
  idempotency_key  TEXT NOT NULL UNIQUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Transactional outbox: written in the same TX as the booking, relayed to Kafka.
-- Guarantees "booking confirmed" and "event published" never diverge.
CREATE TABLE outbox (
  id            BIGSERIAL PRIMARY KEY,
  aggregate     TEXT NOT NULL,
  aggregate_id  TEXT NOT NULL,
  type          TEXT NOT NULL,           -- e.g. BookingConfirmed
  payload       JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at  TIMESTAMPTZ
);
CREATE INDEX outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;

-- ---------- The critical queries ----------

-- HOLD seats (all-or-nothing). Run inside one TX; if rowcount <> number of
-- requested seats, ROLLBACK and return 409. No SELECT-then-UPDATE race exists
-- because the condition and the write are one atomic statement.
--
--   UPDATE show_seats
--      SET status='HELD', hold_id=$hold, hold_user_id=$user,
--          hold_expires_at = now() + interval '5 minutes', version = version + 1
--    WHERE show_id = $show
--      AND seat_id = ANY($seats)
--      AND (status = 'AVAILABLE' OR (status = 'HELD' AND hold_expires_at < now()));
--
-- CONFIRM (after payment captured):
--
--   UPDATE show_seats
--      SET status='BOOKED', booking_id=$booking, hold_id=NULL, hold_expires_at=NULL,
--          version = version + 1
--    WHERE show_id=$show AND hold_id=$hold AND status='HELD';
--
-- SEAT MAP (served from Redis/replica; cheap, eventually consistent is fine
-- because the HOLD statement above is the real arbiter):
--
--   SELECT seat_id,
--          CASE WHEN status='HELD' AND hold_expires_at < now() THEN 'AVAILABLE' ELSE status END
--     FROM show_seats WHERE show_id = $show;
