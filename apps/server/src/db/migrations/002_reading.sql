-- The banks' library. It is the same on both servers, so it is not tied to a run.
CREATE TABLE documents (
  id          text PRIMARY KEY,
  issuer      text NOT NULL,
  title       text NOT NULL,
  issued      date NOT NULL,
  effective   date NOT NULL,
  replaces    text,
  body        text,   -- NULL for a PDF whose text we haven't read yet
  pdf         bytea,
  loaded_at   timestamptz NOT NULL DEFAULT now()
);

-- A rule changed during a run counts for that run only.
CREATE TABLE run_rule_changes (
  run_uid      uuid NOT NULL REFERENCES runs,
  n            integer NOT NULL,
  bank         text NOT NULL,
  withdrawn_id text NOT NULL,
  document     jsonb NOT NULL,
  reading      jsonb NOT NULL,
  method       text NOT NULL CHECK (method IN ('LLM', 'BASIC')),
  PRIMARY KEY (run_uid, n)
);

-- What we understood from a message or file. source_id is the city's id, such as MSG-909 or F-3.
CREATE TABLE readings (
  run_uid    uuid NOT NULL REFERENCES runs,
  source_id  text NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('MESSAGE', 'FILE')),
  reading    jsonb NOT NULL,
  method     text NOT NULL CHECK (method IN ('LLM', 'BASIC')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (run_uid, source_id)
);

-- One row for each LLM request, failed ones too. run_uid is NULL for work outside a run.
CREATE TABLE llm_calls (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_uid       uuid REFERENCES runs,
  source_id     text NOT NULL,
  purpose       text NOT NULL,
  model         text NOT NULL,
  input_tokens  integer NOT NULL,
  output_tokens integer NOT NULL,
  cost_usd      numeric(12, 6) NOT NULL,
  duration_ms   integer NOT NULL,
  error         text,
  called_at     timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX llm_calls_by_source ON llm_calls (run_uid, source_id);
