-- Pickleball competition schema

CREATE TABLE tournaments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL,
  date        TEXT,
  venue       TEXT,
  courts      INTEGER NOT NULL DEFAULT 4,
  -- bumped on every write so clients can poll cheaply
  version     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE events (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id     INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  name              TEXT    NOT NULL,
  kind              TEXT    NOT NULL CHECK (kind IN ('singles', 'doubles')),
  format            TEXT    NOT NULL CHECK (format IN ('rr', 'se', 'rr_ko')),
  pools             INTEGER NOT NULL DEFAULT 1,
  advance           INTEGER NOT NULL DEFAULT 2,   -- qualifiers per pool (rr_ko)
  best_of           INTEGER NOT NULL DEFAULT 1 CHECK (best_of IN (1, 3, 5)),
  points_to_win     INTEGER NOT NULL DEFAULT 11,
  max_entries       INTEGER,
  registration_open INTEGER NOT NULL DEFAULT 1,
  -- registration -> pools -> knockout -> complete   (rr skips knockout, se skips pools)
  status            TEXT    NOT NULL DEFAULT 'registration',
  created_at        TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_events_tournament ON events(tournament_id);

CREATE TABLE entries (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id    INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  player1     TEXT    NOT NULL,
  player2     TEXT,
  contact     TEXT,              -- only visible to the organiser
  seed        INTEGER,
  withdrawn   INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_entries_event ON entries(event_id);

CREATE TABLE matches (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id    INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  stage       TEXT    NOT NULL CHECK (stage IN ('pool', 'ko')),
  pool        INTEGER,           -- 0-based pool index (pool stage)
  round       INTEGER NOT NULL,  -- 1-based
  slot        INTEGER NOT NULL,  -- position within round
  entry1_id   INTEGER REFERENCES entries(id),
  entry2_id   INTEGER REFERENCES entries(id),
  scores      TEXT,              -- JSON [[a,b],[a,b],...]
  winner_id   INTEGER REFERENCES entries(id),
  note        TEXT,              -- e.g. 'W/O', 'Retired'
  -- waiting (opponent TBD) | ready | on_court | done | bye
  status      TEXT    NOT NULL DEFAULT 'waiting',
  court       INTEGER,
  started_at  TEXT,
  finished_at TEXT
);
CREATE INDEX idx_matches_event ON matches(event_id);
