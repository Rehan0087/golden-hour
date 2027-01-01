-- A bank's access to its portal. Suspending it closes the portal only: its cases go on.
CREATE TABLE banks (
  bank       text PRIMARY KEY,
  name       text NOT NULL,
  status     text NOT NULL DEFAULT 'NOT_JOINED' CHECK (status IN ('NOT_JOINED', 'PENDING', 'APPROVED', 'SUSPENDED')),
  changed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO banks (bank, name) VALUES
  ('BCB', 'Byte City Bank'), ('DOEL', 'Doel Wallet'), ('NEON', 'Neon Bank'), ('OHB', 'Old Harbour Bank'), ('SKY', 'Skyline Bank');

CREATE TABLE users (
  user_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE,
  name          text NOT NULL,
  password_hash text NOT NULL,
  role          text NOT NULL CHECK (role IN ('ADMIN', 'OFFICER')),
  bank          text REFERENCES banks,
  -- Each officer is approved too. Otherwise anyone could sign up for a bank that is already approved.
  is_approved   boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((role = 'OFFICER') = (bank IS NOT NULL))
);

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

ALTER TABLE notices ADD COLUMN written_by uuid REFERENCES users;

-- An officer says that a decision was wrong, and why. Later cases like it take this into account.
CREATE TABLE corrections (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_uid   uuid NOT NULL REFERENCES cases,
  account_id text NOT NULL,
  bank       text NOT NULL REFERENCES banks,
  user_id    uuid NOT NULL REFERENCES users,
  -- HONEST: the money should not be frozen. STOLEN: it should be.
  verdict    text NOT NULL CHECK (verdict IN ('HONEST', 'STOLEN')),
  reason     text NOT NULL,
  -- What the decision was based on, so that similar cases can be found.
  kind         text NOT NULL,
  account_type text NOT NULL,
  signals      text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (case_uid, account_id)
);
