-- Encrypted, short-lived backup transport sessions; decryption keys are never stored in D1.
CREATE TABLE IF NOT EXISTS backup_transfer_sessions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  parts INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  plain_sha256 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'uploading',
  message_id INTEGER,
  created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS backup_transfer_parts (
  session_id TEXT NOT NULL REFERENCES backup_transfer_sessions(id) ON DELETE CASCADE,
  part_no INTEGER NOT NULL,
  ciphertext TEXT NOT NULL,
  PRIMARY KEY (session_id, part_no)
);
CREATE INDEX IF NOT EXISTS backup_transfer_sessions_created ON backup_transfer_sessions(created_ms);
