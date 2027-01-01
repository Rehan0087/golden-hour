-- One play of a problem. run_id repeats (every new Test Runner starts at R-1), so run_uid is our own key.
CREATE TABLE runs (
  run_uid            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  city_url           text NOT NULL,
  run_id             text NOT NULL,
  status             text NOT NULL DEFAULT 'JOINING' CHECK (status IN ('JOINING', 'RUNNING', 'ENDED', 'GONE')),
  starts_at          timestamptz,
  ends_at            timestamptz,
  seconds_per_minute integer,
  created_at         timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX runs_by_city_id ON runs (city_url, run_id, created_at DESC);

CREATE TABLE run_banks (
  run_uid      uuid NOT NULL REFERENCES runs,
  bank         text NOT NULL,
  connected_at timestamptz,
  PRIMARY KEY (run_uid, bank)
);

-- Every event as received. This table is also the worker's queue.
CREATE TABLE events (
  run_uid         uuid NOT NULL REFERENCES runs,
  n               integer NOT NULL,
  kind            text NOT NULL,
  city_time       timestamptz NOT NULL,
  payload         jsonb NOT NULL,
  received_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  status          text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DONE', 'FAILED')),
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  processed_at    timestamptz,
  last_error      text,
  PRIMARY KEY (run_uid, n)
);
CREATE INDEX events_pending ON events (next_attempt_at) WHERE status = 'PENDING';
