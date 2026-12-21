CREATE SCHEMA IF NOT EXISTS invage_portfolio;

CREATE TABLE IF NOT EXISTS invage_portfolio.sources (
  user_id uuid PRIMARY KEY REFERENCES utarus.users(id) ON DELETE CASCADE,
  revision bigint NOT NULL,
  fingerprint text NOT NULL,
  settings jsonb NOT NULL
);

CREATE TABLE IF NOT EXISTS invage_portfolio.broker_access_metadata (
  user_id uuid NOT NULL REFERENCES utarus.users(id) ON DELETE CASCADE,
  access_id text NOT NULL,
  display_order integer NOT NULL,
  metadata jsonb NOT NULL,
  PRIMARY KEY (user_id, access_id)
);

CREATE TABLE IF NOT EXISTS invage_portfolio.broker_connection_metadata (
  user_id uuid NOT NULL REFERENCES utarus.users(id) ON DELETE CASCADE,
  connection_id text NOT NULL,
  access_id text NOT NULL,
  channel text NOT NULL,
  display_order integer NOT NULL,
  metadata jsonb NOT NULL,
  PRIMARY KEY (user_id, connection_id),
  UNIQUE (user_id, channel),
  FOREIGN KEY (user_id, access_id) REFERENCES invage_portfolio.broker_access_metadata(user_id, access_id)
);

-- Source rows are replaced by Utarus in the same transaction as the account
-- revision. Keep portfolio input identity independent of notes and scheduling.
CREATE OR REPLACE FUNCTION invage_portfolio.set_source(owner_id uuid, source_revision bigint, source jsonb)
RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  connections jsonb;
  fingerprint text;
  settings jsonb;
BEGIN
  SELECT jsonb_object_agg(key, value - 'sync_schedule' - 'access_revision') INTO connections
  FROM jsonb_each(COALESCE(NULLIF(source -> 'broker_connections', 'null'::jsonb), '{}'::jsonb));
  fingerprint := encode(sha256(convert_to(jsonb_build_array(
    source -> 'portfolio', source -> 'cash', source -> 'deposits', source -> 'treasury',
    connections, source -> 'broker_history', source -> 'option_executions',
    source -> 'option_events', source -> 'option_observations', source -> 'option_identities',
    source -> 'broker_statement_evidence', source -> 'demo_workbook', source -> 'demo_completion'
  )::text, 'UTF8')), 'hex');
  SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb) INTO settings
  FROM jsonb_each(source)
  WHERE key IN ('experience_settings', 'option_journal', 'treasury', 'daily_broker_sync');
  INSERT INTO invage_portfolio.sources (user_id, revision, fingerprint, settings)
  VALUES (owner_id, source_revision, fingerprint, settings)
  ON CONFLICT (user_id) DO UPDATE
  SET revision = EXCLUDED.revision, fingerprint = EXCLUDED.fingerprint, settings = EXCLUDED.settings
  WHERE sources.revision <= excluded.revision;
END;
$$;

CREATE OR REPLACE FUNCTION invage_portfolio.track_source() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  PERFORM invage_portfolio.set_source(NEW.user_id, NEW.revision, NEW.data);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS invage_portfolio_track_source ON utarus.user_extension_state;
CREATE TRIGGER invage_portfolio_track_source
AFTER INSERT OR UPDATE ON utarus.user_extension_state
FOR EACH ROW EXECUTE FUNCTION invage_portfolio.track_source();

SELECT invage_portfolio.set_source(e.user_id, e.revision, e.data)
FROM utarus.user_extension_state e
LEFT JOIN invage_portfolio.sources s ON s.user_id = e.user_id
WHERE s.user_id IS NULL OR s.revision <> e.revision;

CREATE TABLE IF NOT EXISTS invage_portfolio.generations (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES invage_portfolio.sources(user_id) ON DELETE CASCADE,
  version integer NOT NULL,
  fingerprint text NOT NULL,
  source_fingerprint text NOT NULL,
  display_name text NOT NULL,
  snapshots_key text NOT NULL,
  calculated_at text NOT NULL,
  UNIQUE (user_id, id)
);

CREATE TABLE IF NOT EXISTS invage_portfolio.parts (
  generation_id uuid NOT NULL REFERENCES invage_portfolio.generations(id) ON DELETE CASCADE,
  kind text NOT NULL,
  value json NOT NULL,
  PRIMARY KEY (generation_id, kind)
);

CREATE TABLE IF NOT EXISTS invage_portfolio.active_generations (
  user_id uuid PRIMARY KEY,
  generation_id uuid NOT NULL,
  FOREIGN KEY (user_id, generation_id) REFERENCES invage_portfolio.generations(user_id, id) ON DELETE CASCADE
);

-- Dates, account channels, and broker groups are independent axes. A page
-- reads one cell, while the generation header keeps every cell on one basis.
CREATE TABLE IF NOT EXISTS invage_portfolio.dashboard_scopes (
  generation_id uuid NOT NULL REFERENCES invage_portfolio.generations(id) ON DELETE CASCADE,
  broker_group text NOT NULL,
  valuation_key text NOT NULL,
  account_channel text NOT NULL,
  value json NOT NULL,
  wire text NOT NULL,
  wheel_wire text NOT NULL,
  PRIMARY KEY (generation_id, broker_group, valuation_key, account_channel)
);

CREATE TABLE IF NOT EXISTS invage_portfolio.valuation_snapshots (
  generation_id uuid NOT NULL REFERENCES invage_portfolio.generations(id) ON DELETE CASCADE,
  valuation_date date NOT NULL,
  value jsonb NOT NULL,
  PRIMARY KEY (generation_id, valuation_date)
);

CREATE TABLE IF NOT EXISTS invage_portfolio.option_history_rows (
  generation_id uuid NOT NULL REFERENCES invage_portfolio.generations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('episode', 'trade', 'execution')),
  ordinal bigint NOT NULL,
  channel text NOT NULL,
  account_id text NOT NULL,
  underlying text NOT NULL,
  option_right text NOT NULL,
  side text NOT NULL,
  expiry text NOT NULL,
  strike double precision,
  event_date text NOT NULL,
  status text NOT NULL,
  historical boolean NOT NULL,
  search_label text NOT NULL,
  value json NOT NULL,
  PRIMARY KEY (generation_id, kind, ordinal)
);

CREATE INDEX IF NOT EXISTS portfolio_history_channel
  ON invage_portfolio.option_history_rows (generation_id, kind, channel, ordinal);
CREATE INDEX IF NOT EXISTS portfolio_history_contract
  ON invage_portfolio.option_history_rows
    (generation_id, kind, channel, account_id, underlying, option_right, expiry, strike);
