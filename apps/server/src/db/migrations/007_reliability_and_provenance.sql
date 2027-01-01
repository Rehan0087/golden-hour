-- 1. Action superseding, dispatch correlation, and terminal HTTP refusal metadata
ALTER TABLE actions DROP CONSTRAINT IF EXISTS actions_status_check;
ALTER TABLE actions
  ADD CONSTRAINT actions_status_check CHECK (status IN ('PLANNED', 'SENDING', 'UNKNOWN', 'STARTED', 'DONE', 'FAILED', 'SUPERSEDED')),
  ADD COLUMN IF NOT EXISTS superseded_reason text,
  ADD COLUMN IF NOT EXISTS sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS error_code text,
  ADD COLUMN IF NOT EXISTS http_status integer;

-- 2. Authoritative provenance for freezes placed by our service
ALTER TABLE freezes
  ADD COLUMN IF NOT EXISTS action_uid uuid REFERENCES actions(action_uid),
  ADD COLUMN IF NOT EXISTS evidence text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS traced_refs text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS theft_refs text[] NOT NULL DEFAULT '{}';

-- 3. Simulator source isolation (hash of CITY_URL + CITY_KEY; raw key is never stored)
ALTER TABLE runs
  ADD COLUMN IF NOT EXISTS source_hash text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS runs_by_source_id ON runs (city_url, source_hash, run_id, created_at DESC);

-- 4. Follow-up cases after closure and safer owner matching
ALTER TABLE cases
  ADD COLUMN IF NOT EXISTS parent_case_uid uuid REFERENCES cases(case_uid),
  ADD COLUMN IF NOT EXISTS customer_id text,
  ADD COLUMN IF NOT EXISTS source_account text;

ALTER TABLE case_thefts DROP CONSTRAINT IF EXISTS case_thefts_pkey;
ALTER TABLE case_thefts ADD PRIMARY KEY (run_uid, transfer_ref, case_uid);
CREATE INDEX IF NOT EXISTS case_thefts_by_ref ON case_thefts (run_uid, transfer_ref);
