ALTER TABLE cases
  ADD COLUMN city_case_id      text,
  ADD COLUMN closed_at         timestamptz, -- city time
  ADD COLUMN outcome           text,
  ADD COLUMN message_to_caller text,
  ADD COLUMN report_to_bank    text;

ALTER TABLE case_messages ADD COLUMN sent_to_city boolean NOT NULL DEFAULT false;

-- Every action is saved here before it is sent, so that a crash or timeout can't lose or repeat it.
CREATE TABLE actions (
  action_uid     uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- also the Idempotency-Key
  case_uid       uuid NOT NULL REFERENCES cases,
  key            text NOT NULL,   -- what it is for, such as ask:POLICE_REPORT. One case never does the same thing twice
  type           text NOT NULL,
  request        jsonb NOT NULL,
  /*
   PLANNED  not sent yet, or certain not to have happened
   SENDING  sent, no answer yet. After a restart this means UNKNOWN
   UNKNOWN  the bank didn't answer: it may or may not have happened
   STARTED  the city accepted it, and the result comes at ready_at
   DONE     the result is here
   FAILED   the city refused the request itself
  */
  status         text NOT NULL DEFAULT 'PLANNED' CHECK (status IN ('PLANNED', 'SENDING', 'UNKNOWN', 'STARTED', 'DONE', 'FAILED')),
  tries          integer NOT NULL DEFAULT 0,
  next_try_at    timestamptz NOT NULL DEFAULT now(),
  city_action_id text,
  ready_at       timestamptz,
  result         jsonb,
  error          text,
  planned_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (case_uid, key)
);
CREATE INDEX actions_by_city_id ON actions (city_action_id);

CREATE TABLE freezes (
  run_uid    uuid NOT NULL REFERENCES runs,
  freeze_id  text NOT NULL,
  case_uid   uuid NOT NULL REFERENCES cases,
  account_id text NOT NULL,
  amount     integer NOT NULL,
  kind       text NOT NULL,
  basis      text NOT NULL,
  status     text NOT NULL,
  expires_at timestamptz, -- city time, worked out from the bank's document. NULL for a permanent freeze
  PRIMARY KEY (run_uid, freeze_id)
);
CREATE INDEX freezes_by_case ON freezes (case_uid);

-- Statements, files and approvals that came in for a case.
CREATE TABLE evidence (
  run_uid     uuid NOT NULL REFERENCES runs,
  evidence_id text NOT NULL,
  case_uid    uuid NOT NULL REFERENCES cases,
  kind        text NOT NULL CHECK (kind IN ('STATEMENT', 'FILE', 'APPROVAL')),
  info        text,    -- what was asked for, such as HOW_IT_HAPPENED
  account_id  text,    -- for an approval
  amount      integer, -- for an approval
  text        text,
  reading     jsonb,
  city_time   timestamptz NOT NULL,
  PRIMARY KEY (run_uid, evidence_id)
);
CREATE INDEX evidence_by_case ON evidence (case_uid);

-- Answers to messages that need no case, and to people who only reported for someone else.
CREATE TABLE replies (
  run_uid    uuid NOT NULL REFERENCES runs,
  message_id text NOT NULL,
  text       text NOT NULL,
  documents  text[] NOT NULL DEFAULT '{}',
  sent_at    timestamptz,
  PRIMARY KEY (run_uid, message_id)
);

-- Short messages that a bank writes in its portal. They help answer questions and can never allow a freeze.
CREATE TABLE notices (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bank       text NOT NULL,
  title      text NOT NULL,
  body       text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
