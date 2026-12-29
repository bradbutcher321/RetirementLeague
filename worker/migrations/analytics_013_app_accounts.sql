-- The iPhone app's accounts (src/espnLogin.js). An account is a person, not a
-- team: app_memberships says which teams they have, in any league.
-- Database: retirement-league-analytics (DB).
CREATE TABLE IF NOT EXISTS app_accounts (
  id TEXT PRIMARY KEY,
  espn_swid TEXT UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS app_sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS app_memberships (
  account_id TEXT NOT NULL,
  provider TEXT NOT NULL,   -- 'espn' (later 'sleeper')
  league_id TEXT NOT NULL,
  season INTEGER NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  team_id TEXT NOT NULL,
  team_name TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (account_id, provider, league_id, season, team_id)
);
