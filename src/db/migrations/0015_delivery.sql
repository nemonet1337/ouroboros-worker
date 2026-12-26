CREATE TABLE IF NOT EXISTS event_delivery (
  id TEXT PRIMARY KEY,
  payload TEXT,
  target TEXT,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL,
  owner TEXT,
  error_kind TEXT
);
CREATE INDEX IF NOT EXISTS delivery_target ON event_delivery(target,state);
CREATE INDEX IF NOT EXISTS delivery_due ON event_delivery(state, available_at);
