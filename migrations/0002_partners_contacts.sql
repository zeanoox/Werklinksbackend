ALTER TABLE quotes ADD COLUMN confirm_status TEXT;

CREATE TABLE IF NOT EXISTS partners (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reference TEXT NOT NULL UNIQUE,
  company TEXT NOT NULL,
  contact_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  kvk TEXT NOT NULL,
  services TEXT NOT NULL,
  area TEXT NOT NULL,
  team_size TEXT,
  website_url TEXT,
  message TEXT,
  lang TEXT NOT NULL DEFAULT 'nl',
  status TEXT NOT NULL DEFAULT 'new',
  notes TEXT,
  email_status TEXT,
  confirm_status TEXT,
  ip_hash TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_partners_ip ON partners(ip_hash, created_at);

CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reference TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT,
  subject TEXT,
  message TEXT NOT NULL,
  lang TEXT NOT NULL DEFAULT 'nl',
  status TEXT NOT NULL DEFAULT 'new',
  notes TEXT,
  email_status TEXT,
  confirm_status TEXT,
  ip_hash TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_contacts_ip ON contacts(ip_hash, created_at);
