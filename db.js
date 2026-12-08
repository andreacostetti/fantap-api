import Database from 'better-sqlite3';
import path from 'path';

const dbPath = path.join(process.cwd(), 'fantap.db');
const db = new Database(dbPath);

// Ottimizzazioni per alta concorrenza (4.000 utenti)
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_votes_event_id ON votes(event_id);
  CREATE INDEX IF NOT EXISTS idx_votes_match_player ON votes(match_id, player_id);
  CREATE INDEX IF NOT EXISTS idx_players_matches_match ON players_matches(match_id);
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    team TEXT DEFAULT 'default',
    status TEXT DEFAULT 'DRAFT', -- DRAFT | LIVE | ENDED
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    match_id TEXT NOT NULL,
    type TEXT NOT NULL,           -- QUIZ | PREDICTION | POLL
    question TEXT NOT NULL,
    options_json TEXT NOT NULL,   -- es. ["Opzione A","Opzione B"]
    correct_option INTEGER,       -- NULL finché non si chiude/rivela
    duration_sec INTEGER DEFAULT 20,
    status TEXT DEFAULT 'PENDING',-- PENDING | OPEN | CLOSED | RESULTS
    opened_at INTEGER,
    FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    nickname TEXT NOT NULL,
    email TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(email)
  );

  CREATE TABLE IF NOT EXISTS players_matches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    match_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    points INTEGER NOT NULL DEFAULT 0,
    UNIQUE(match_id, user_id),
    FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS votes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL,
    match_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    choice INTEGER NOT NULL,
    points INTEGER DEFAULT 0,
    answered_at INTEGER NOT NULL,
    UNIQUE(event_id, player_id),
    FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
    FOREIGN KEY (player_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS admin_logins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    surname TEXT NOT NULL,
    email TEXT NOT NULL,
    team TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    active BOOLEAN DEFAULT 1,
    created_at INTEGER NOT NULL
  )
`);

export default db;