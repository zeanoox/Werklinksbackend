CREATE TABLE IF NOT EXISTS quotes (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  reference     TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  company       TEXT,
  email         TEXT NOT NULL,
  phone         TEXT NOT NULL,
  customer_type TEXT NOT NULL,
  service       TEXT NOT NULL,
  frequency     TEXT NOT NULL,
  location      TEXT NOT NULL,
  start_date    TEXT,
  message       TEXT NOT NULL,
  lang          TEXT NOT NULL DEFAULT 'nl',
  status        TEXT NOT NULL DEFAULT 'new',
  notes         TEXT,
  email_status  TEXT,
  ip_hash       TEXT,
  user_agent    TEXT,
  created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_quotes_created ON quotes(created_at);
CREATE INDEX IF NOT EXISTS idx_quotes_ip ON quotes(ip_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_quotes_status ON quotes(status);
