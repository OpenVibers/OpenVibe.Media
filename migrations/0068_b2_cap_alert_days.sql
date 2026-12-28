-- phase: expand
-- One alert per UTC day and threshold, even across service restarts.
CREATE TABLE media_b2_cap_alert_days (
    day text COLLATE "C" NOT NULL,
    threshold_percent integer NOT NULL CHECK (threshold_percent IN (60, 85)),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (day, threshold_percent)
);
