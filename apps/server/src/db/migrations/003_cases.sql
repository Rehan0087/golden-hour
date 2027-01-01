CREATE TABLE cases (
  case_uid       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_uid        uuid NOT NULL REFERENCES runs,
  kind           text NOT NULL CHECK (kind IN ('THEFT', 'RELEASE')),
  -- The owner of the money, as far as we know: from the records, or the name that a relative gave.
  owner_name     text,
  claimed_amount integer,
  opened_at      timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX cases_by_run ON cases (run_uid);

CREATE TABLE case_messages (
  run_uid    uuid NOT NULL REFERENCES runs,
  message_id text NOT NULL,
  case_uid   uuid NOT NULL REFERENCES cases,
  PRIMARY KEY (run_uid, message_id)
);

-- A stolen transfer belongs to one case. This is what joins several messages about one theft.
CREATE TABLE case_thefts (
  run_uid      uuid NOT NULL REFERENCES runs,
  transfer_ref text NOT NULL,
  case_uid     uuid NOT NULL REFERENCES cases,
  PRIMARY KEY (run_uid, transfer_ref)
);

-- Accounts that a case's stolen money reached. Cases that share one are linked.
CREATE TABLE case_accounts (
  case_uid   uuid NOT NULL REFERENCES cases,
  account_id text NOT NULL,
  received   integer NOT NULL,
  PRIMARY KEY (case_uid, account_id)
);
CREATE INDEX case_accounts_by_account ON case_accounts (account_id);

-- The result of each look at a case. The newest one counts; the older ones show how our view changed.
CREATE TABLE investigations (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_uid   uuid NOT NULL REFERENCES cases,
  city_time  timestamptz NOT NULL,
  result     jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX investigations_by_case ON investigations (case_uid, id DESC);

-- Everything done in a case, in order.
CREATE TABLE case_steps (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_uid  uuid NOT NULL REFERENCES cases,
  city_time timestamptz NOT NULL,
  kind      text NOT NULL,
  summary   text NOT NULL,
  detail    jsonb,
  done_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX case_steps_by_case ON case_steps (case_uid, id);
