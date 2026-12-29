-- phase: expand
-- An explicit daily download refusal is account-wide and must survive a process restart.
CREATE TABLE IF NOT EXISTS media_b2_read_refusals (
    day text COLLATE "C" PRIMARY KEY,
    refused_at timestamptz NOT NULL DEFAULT now()
);
