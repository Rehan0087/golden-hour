ALTER TABLE freezes ADD COLUMN accepted_at timestamptz; -- city time of the last acceptance or renewal

-- How long temporary freezes really lasted, seen when one lapsed. A bank's document can be wrong about this.
CREATE TABLE observed_freeze_lengths (
  basis       text PRIMARY KEY,
  minutes     integer NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now()
);
