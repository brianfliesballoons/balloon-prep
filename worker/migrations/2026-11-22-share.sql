-- 2026-11-22: a student can choose to share their study progress with their instructor (Learn → "Share my progress").
-- One row per student, replaced on every update; deleted when they turn sharing off, leave, or are removed.
-- snap = JSON {track, at, flags:[[qid,pick]], due:[[qid,pick]], rdy:{shown,state,last,prof,keys,full}}; pick = their latest answer, -1 = none.
CREATE TABLE IF NOT EXISTS shares (
  sid TEXT PRIMARY KEY REFERENCES students(sid),
  code TEXT NOT NULL REFERENCES classes(code),
  snap TEXT NOT NULL,
  updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS shares_code ON shares(code);
