-- 2026-12-06: sign the iPhone app (Pilot Test Prep) in to the same account as the website, with a one-time code.
-- The signed-in website asks for a code; the app types it and gets its own session. Codes live 10 minutes, work once,
-- and are stored only as a salted SHA-256 hash.
CREATE TABLE IF NOT EXISTS links (
  ch TEXT PRIMARY KEY,
  uid TEXT NOT NULL REFERENCES users(uid),
  exp INTEGER NOT NULL,
  made INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS links_uid ON links(uid);
