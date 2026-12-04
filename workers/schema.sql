CREATE TABLE IF NOT EXISTS audit_reports (token TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, email TEXT NOT NULL, url TEXT NOT NULL, contact_json TEXT NOT NULL, report_json TEXT NOT NULL DEFAULT '{}', stages_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'pending', next_stage INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS deliveries (delivery_key TEXT PRIMARY KEY, state TEXT NOT NULL, contact_id TEXT, message_id TEXT, thread_id TEXT, error TEXT, updated_at TEXT NOT NULL, logged INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS contact_locks (email TEXT PRIMARY KEY, lease_until INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS rate_limits (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS audit_reports_created ON audit_reports(created_at);
CREATE TABLE IF NOT EXISTS contact_records (email TEXT PRIMARY KEY, contact_id TEXT NOT NULL, state TEXT NOT NULL, row_index INTEGER);
