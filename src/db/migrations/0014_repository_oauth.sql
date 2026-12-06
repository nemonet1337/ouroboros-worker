CREATE TABLE IF NOT EXISTS oauth_transactions (
  state_hash TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL,
  provider TEXT NOT NULL,
  verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  claim TEXT
);

CREATE TABLE IF NOT EXISTS repository_oauth (
  provider TEXT PRIMARY KEY,
  account TEXT,
  credentials TEXT,
  expires_at INTEGER,
  version TEXT NOT NULL,
  refresh_claim TEXT,
  refresh_until INTEGER
);
