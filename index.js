import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import db from './db.js';
import jwt from 'jsonwebtoken';

const app = express();
const PORT = process.env.PORT || 3000;
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim());
const JWT_SECRET = process.env.JWT_SECRET;

app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
    return cb(new Error('Not allowed by CORS'));
  }
}));
app.use(express.json());

// ==========================================
// PREPARED STATEMENTS & STATO IN MEMORIA RAM
// ==========================================

const stmtGetMatch = db.prepare('SELECT * FROM matches WHERE id = ?');
const stmtCountPlayers = db.prepare('SELECT COUNT(*) as count FROM players_matches WHERE match_id = ?');
const stmtGetActiveEvent = db.prepare(`
  SELECT * FROM events 
  WHERE match_id = ? AND status IN ('OPEN', 'CLOSED', 'RESULTS') 
  ORDER BY opened_at DESC LIMIT 1
`);
const stmtGetEventVotesCount = db.prepare('SELECT choice, COUNT(*) as cnt FROM votes WHERE event_id = ? GROUP BY choice');
const stmtGetEventLeaderboard = db.prepare(`
  SELECT u.nickname, v.points 
  FROM votes v JOIN users u ON v.player_id = u.id 
  WHERE v.event_id = ? AND v.points > 0 
  ORDER BY v.points DESC, v.answered_at ASC LIMIT 10
`);
const stmtGetAllPlayers = db.prepare(`
  SELECT pm.user_id, u.nickname, pm.points
  FROM players_matches pm
  JOIN users u ON pm.user_id = u.id
  WHERE pm.match_id = ?
  ORDER BY pm.points DESC, pm.id ASC
`);
const stmtGetMatchLeaderboard = db.prepare(`
  SELECT u.nickname, pm.points 
  FROM players_matches pm
  JOIN users u ON pm.user_id = u.id
  WHERE pm.match_id = ? AND pm.points > 0 
  ORDER BY pm.points DESC LIMIT 10
`);
const stmtInsertPlayerMatch = db.prepare(`
  INSERT OR IGNORE INTO players_matches (match_id, user_id, points) VALUES (?, ?, 0)
`);
const stmtInsertVote = db.prepare(`
  INSERT OR IGNORE INTO votes (event_id, match_id, player_id, choice, answered_at)
  VALUES (?, ?, ?, ?, ?)
`);

let liveStats = {};                  // { [eventId]: [countOpt0, countOpt1, ...] }
let dirtyMatches = new Set();        // Partite che hanno ricevuto voti (aggiornamento leggero)
let dirtyRankings = new Set();       // Partite con nuovi iscritti o nuovi punteggi (aggiornamento classifica)
let cachedLiveJsons = new Map();     // matchId -> stringa JSON pronta
let cachedRankingsData = new Map();  // matchId -> { matchMeta, eventBase, eventLeaderboard, matchLeaderboard }
let teamLiveMatchMap = new Map();    // teamSlug -> matchId attualmente LIVE
let resultsTimers = new Map();       // matchId -> TimeoutID per nascondere i risultati dopo 15s
let matchRankings = new Map();       // matchId -> Map(playerId -> rankObj)
let finalMatchJsons = new Map();     // matchId -> stringa JSON finale

let activeEventsMeta = new Map();    // eventId -> { id, match_id, status, opened_at, duration_sec, optionsCount }
let eventVoters = new Map();         // eventId -> Set(playerId) per bloccare doppi voti in RAM
let pendingVotes = [];               // Coda di voti da scrivere su SQLite in blocco

function slugify(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Transazione singola per salvare centinaia/migliaia di voti insieme
const flushVotesTransaction = db.transaction((batch) => {
  for (const v of batch) {
    stmtInsertPlayerMatch.run(v.matchId, v.playerId);
    stmtInsertVote.run(v.eventId, v.matchId, v.playerId, v.choice, v.answeredAt);
  }
});

function flushPendingVotes() {
  if (pendingVotes.length === 0) return;
  const batch = pendingVotes;
  pendingVotes = [];
  try {
    flushVotesTransaction(batch);
  } catch (err) {
    console.error('Errore flush voti:', err);
  }
}

function rebuildLiveJsonForMatch(matchId, forceFullRebuild = false) {
  const needFullRebuild = forceFullRebuild || dirtyRankings.has(matchId) || !cachedRankingsData.has(matchId);

  if (needFullRebuild) {
    const match = stmtGetMatch.get(matchId);

    if (!match || match.status !== 'LIVE') {
      cachedLiveJsons.delete(matchId);
      cachedRankingsData.delete(matchId);
      matchRankings.delete(matchId);
      dirtyMatches.delete(matchId);
      dirtyRankings.delete(matchId);
      if (match?.team && teamLiveMatchMap.get(slugify(match.team)) === matchId) {
        teamLiveMatchMap.delete(slugify(match.team));
      }
      return;
    }

    if (slugify(match.team)) {
      teamLiveMatchMap.set(slugify(match.team), match.id);
    }

    const playersCount = stmtCountPlayers.get(match.id).count;
    const activeEvent = stmtGetActiveEvent.get(match.id);

    let eventBase = null;
    let eventLeaderboard = [];

    if (activeEvent) {
      const options = JSON.parse(activeEvent.options_json);
      if (!liveStats[activeEvent.id]) {
        const counts = new Array(options.length).fill(0);
        const rows = stmtGetEventVotesCount.all(activeEvent.id);
        for (const r of rows) {
          if (r.choice >= 0 && r.choice < counts.length) counts[r.choice] = r.cnt;
        }
        liveStats[activeEvent.id] = counts;
      }

      eventBase = {
        id: activeEvent.id,
        type: activeEvent.type,
        status: activeEvent.status,
        question: activeEvent.question,
        options,
        openedAt: activeEvent.opened_at,
        durationSec: activeEvent.duration_sec,
        correctOption: activeEvent.status === 'RESULTS' ? activeEvent.correct_option : null
      };

      if (activeEvent.status === 'RESULTS') {
        eventLeaderboard = stmtGetEventLeaderboard.all(activeEvent.id);
      }
    }

    // Ricalcola la classifica completa SOLO su join, risultati o cambio stato
    const allPlayers = stmtGetAllPlayers.all(match.id);
    const rankMap = new Map();
    let currentRank = 1;

    for (let i = 0; i < allPlayers.length; i++) {
      if (i > 0 && allPlayers[i].points < allPlayers[i - 1].points) {
        currentRank = i + 1;
      }
      rankMap.set(allPlayers[i].user_id, {
        id: allPlayers[i].user_id,
        nickname: allPlayers[i].nickname,
        total_points: allPlayers[i].points,
        rank: currentRank,
        total_players: allPlayers.length
      });
    }

    matchRankings.set(matchId, rankMap);
    const matchLeaderboard = stmtGetMatchLeaderboard.all(match.id);

    cachedRankingsData.set(matchId, {
      matchMeta: {
        id: match.id,
        team: match.team,
        title: match.title,
        status: match.status,
        playersCount
      },
      eventBase,
      eventLeaderboard,
      matchLeaderboard
    });

    dirtyRankings.delete(matchId);
  }

  // Percorso rapido (eseguito durante i voti): assembla il JSON in RAM senza toccare SQLite
  const base = cachedRankingsData.get(matchId);
  if (!base) return;

  const formattedEvent = base.eventBase
    ? { ...base.eventBase, stats: liveStats[base.eventBase.id] || [] }
    : null;

  cachedLiveJsons.set(matchId, JSON.stringify({
    updatedAt: Date.now(),
    match: base.matchMeta,
    activeEvent: formattedEvent,
    eventLeaderboard: base.eventLeaderboard,
    matchLeaderboard: base.matchLeaderboard
  }));
}

// ==========================================
// RIPRISTINO ALL'AVVIO E TIMER PERIODICI
// ==========================================

db.prepare("SELECT id FROM matches WHERE status = 'LIVE'").all()
  .forEach(m => rebuildLiveJsonForMatch(m.id, true));

db.prepare("SELECT * FROM events WHERE status = 'OPEN'").all().forEach(evt => {
  const options = JSON.parse(evt.options_json);
  activeEventsMeta.set(evt.id, {
    id: evt.id,
    match_id: evt.match_id,
    status: 'OPEN',
    opened_at: evt.opened_at,
    duration_sec: evt.duration_sec || 0,
    optionsCount: options.length
  });
  const existingVoters = db.prepare('SELECT player_id FROM votes WHERE event_id = ?').all(evt.id);
  eventVoters.set(evt.id, new Set(existingVoters.map(r => r.player_id)));
});

// Scarica la coda voti su SQLite ogni 500ms (2 transazioni/sec invece di migliaia)
setInterval(flushPendingVotes, 500);

// Ogni 1,5 secondi aggiorna le partite sporche (se solo voti -> 0 query al DB)
setInterval(() => {
  if (dirtyMatches.size === 0 && dirtyRankings.size === 0) return;

  const toUpdate = new Set([...dirtyMatches, ...dirtyRankings]);
  dirtyMatches.clear();

  for (const matchId of toUpdate) {
    rebuildLiveJsonForMatch(matchId, false);
  }
}, 1500);

process.on('SIGINT', () => { flushPendingVotes(); process.exit(0); });
process.on('SIGTERM', () => { flushPendingVotes(); process.exit(0); });

// ==========================================
// ENDPOINT PUBBLICI (Spettatori & Maxischermo)
// ==========================================

// 1A. JSON Live per singola partita (cached da Cloudflare 1s)
app.get('/live/:matchId.json', (req, res) => {
  const json = cachedLiveJsons.get(req.params.matchId);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=1');

  if (!json) {
    return res.send(JSON.stringify({ updatedAt: Date.now(), match: null, activeEvent: null }));
  }
  res.send(json);
});

// 1B. JSON Live per squadra (per QR code fissi nei palazzetti, es. /live/team/reggiana.json)
app.get('/live/team/:teamFile', (req, res) => {
  const rawTeam = req.params.teamFile.replace(/\.json$/i, '');
  const teamSlug = slugify(rawTeam);

  const activeMatchId = teamLiveMatchMap.get(teamSlug);
  const json = activeMatchId ? cachedLiveJsons.get(activeMatchId) : null;

  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=1');

  if (!json) {
    return res.send(JSON.stringify({ updatedAt: Date.now(), match: null, activeEvent: null }));
  }
  res.send(json);
});

function buildFinalMatchJson(matchId) {
  const rows = db.prepare(`
    SELECT user_id, points
    FROM players_matches
    WHERE match_id = ?
    ORDER BY points DESC, id ASC
  `).all(matchId);

  const rankings = {};
  let currentRank = 1;

  for (let i = 0; i < rows.length; i++) {
    if (i > 0 && rows[i].points < rows[i - 1].points) {
      currentRank = i + 1;
    }
    rankings[rows[i].user_id] = [rows[i].points, currentRank];
  }

  const rows_podium = db.prepare(`
    SELECT pm.user_id, u.nickname, pm.points
    FROM players_matches pm
    JOIN users u ON pm.user_id = u.id
    WHERE pm.match_id = ?
    ORDER BY pm.points DESC, pm.id ASC
  `).all(matchId);

  const podium = rows_podium.slice(0, 3).map((r, idx) => ({
    rank: idx + 1,
    nickname: r.nickname,
    points: r.points
  }));

  finalMatchJsons.set(matchId, JSON.stringify({
    totalPlayers: rows.length,
    podium,
    rankings
  }));
}

app.get('/live/:matchId/final.json', (req, res) => {
  if (!finalMatchJsons.has(req.params.matchId)) {
    const m = db.prepare("SELECT status FROM matches WHERE id = ?").get(req.params.matchId);
    if (!m || m.status !== 'ENDED') {
      return res.status(404).json({ error: 'Classifica finale non ancora disponibile' });
    }
    buildFinalMatchJson(req.params.matchId);
  }

  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.send(finalMatchJsons.get(req.params.matchId));
});

// 2. Registrazione / Join partita
const joinTransaction = db.transaction((matchId, { userId, cleanNick, cleanEmail }) => {
  const match = stmtGetMatch.get(matchId);
  if (!match) return { error: 'Partita non trovata', status: 404 };

  let user = null;

  if (userId) {
    user = db.prepare('SELECT id, nickname, email FROM users WHERE id = ?').get(userId);
    if (!user) {
      return { error: 'Utente non trovato', status: 404, clearStorage: true };
    }
  } else {
    user = db.prepare('SELECT id, nickname, email FROM users WHERE email = ?').get(cleanEmail);

    if (!user) {
      const id = 'usr_' + crypto.randomBytes(6).toString('hex');
      db.prepare('INSERT INTO users (id, nickname, email, created_at) VALUES (?, ?, ?, ?)')
        .run(id, cleanNick, cleanEmail, Date.now());
      user = { id, nickname: cleanNick, email: cleanEmail };
    }
  }

  const linkResult = stmtInsertPlayerMatch.run(matchId, user.id);

  const membership = db.prepare(`
    SELECT points FROM players_matches WHERE match_id = ? AND user_id = ?
  `).get(matchId, user.id);

  return {
    isNewRegistration: linkResult.changes > 0,
    player: {
      id: user.id,
      match_id: matchId,
      nickname: user.nickname,
      email: user.email,
      total_points: membership?.points ?? 0
    }
  };
});

app.post('/join', (req, res) => {
  const { matchId, userId, nickname, email } = req.body;
  if (!matchId) {
    return res.status(400).json({ error: 'matchId mancante' });
  }

  if (!userId && (!nickname?.trim() || !email?.trim())) {
    return res.status(400).json({ error: 'Dati mancanti' });
  }

  const result = joinTransaction(matchId, {
    userId: userId || null,
    cleanEmail: email?.trim().toLowerCase(),
    cleanNick: nickname?.trim().slice(0, 20)
  });

  if (result.error) {
    return res.status(result.status).json({
      error: result.error,
      clearStorage: result.clearStorage || false
    });
  }

  if (result.isNewRegistration) {
    dirtyRankings.add(matchId);
  }

  res.json({ ok: true, player: result.player });
});

// 3. Invio risposta / voto dell'utente (100% in RAM, 0 query SQLite)
app.post('/vote', (req, res) => {
  const { eventId, playerId, choice } = req.body;
  if (!eventId || !playerId || typeof choice !== 'number') {
    return res.status(400).json({ error: 'Parametri non validi' });
  }

  const event = activeEventsMeta.get(eventId);
  if (!event || event.status !== 'OPEN') {
    return res.status(409).json({ error: 'Evento chiuso o non attivo' });
  }

  if (event.duration_sec > 0) {
    const deadline = event.opened_at + (event.duration_sec * 1000) + 3000;
    if (Date.now() > deadline) {
      return res.status(400).json({ error: 'Tempo scaduto' });
    }
  }

  if (choice < 0 || choice >= event.optionsCount) {
    return res.status(400).json({ error: 'Opzione non valida' });
  }

  let voters = eventVoters.get(eventId);
  if (!voters) {
    voters = new Set();
    eventVoters.set(eventId, voters);
  }
  if (voters.has(playerId)) {
    return res.status(409).json({ error: 'Hai già votato per questo evento' });
  }
  voters.add(playerId);

  if (!liveStats[eventId]) liveStats[eventId] = new Array(event.optionsCount).fill(0);
  liveStats[eventId][choice]++;
  dirtyMatches.add(event.match_id);

  pendingVotes.push({
    eventId,
    matchId: event.match_id,
    playerId,
    choice,
    answeredAt: Date.now()
  });

  res.json({ ok: true });
});

// 4. Recupera punteggio aggiornato del singolo utente
app.get('/me/:playerId', (req, res) => {
  const { playerId } = req.params;
  const { matchId } = req.query;

  // 1. Percorso veloce in RAM (0 query al DB durante la diretta)
  if (matchId && matchRankings.has(matchId)) {
    const cachedPlayer = matchRankings.get(matchId).get(playerId);
    if (cachedPlayer) {
      return res.json(cachedPlayer);
    }
  }

  // 2. Fallback SQLite (per partite già ENDED o richieste senza matchId)
  if (matchId) {
    const player = db.prepare(`
      SELECT 
        u.id, 
        u.nickname, 
        COALESCE(pm.points, 0) AS total_points,
        (
          SELECT COUNT(*) + 1 
          FROM players_matches pm2 
          WHERE pm2.match_id = ? AND pm2.points > COALESCE(pm.points, 0)
        ) AS rank,
        (
          SELECT COUNT(*) FROM players_matches WHERE match_id = ?
        ) AS total_players
      FROM users u
      LEFT JOIN players_matches pm ON pm.user_id = u.id AND pm.match_id = ?
      WHERE u.id = ?
    `).get(matchId, matchId, matchId, playerId);

    if (!player) return res.status(404).json({ error: 'Utente non trovato' });
    return res.json(player);
  }

  const player = db.prepare(`
    SELECT u.id, u.nickname, COALESCE(SUM(pm.points), 0) AS total_points
    FROM users u
    LEFT JOIN players_matches pm ON pm.user_id = u.id
    WHERE u.id = ?
    GROUP BY u.id
  `).get(playerId);

  if (!player) return res.status(404).json({ error: 'Utente non trovato' });
  res.json(player);
});

// ==========================================
// MIDDLEWARE E ENDPOINT ADMIN
// ==========================================
function requireAdmin(req, res, next) {
  const userToken = req.headers.authorization?.split(' ')[1];
  const verifiedToken = verifyToken(userToken);

  if (!verifiedToken) {
    return res.status(401).json({ error: 'Non autorizzato' });
  }
  req.user = verifiedToken;
  next();
}

app.post('/admin/login', async (req, res) => {
  const adminUser = await loginUser(req.body.email, req.body.password);
  if (adminUser) {
    const token = generateToken(adminUser);
    return res.json({ ok: true, token, team: adminUser.team, teamSlug: slugify(adminUser.team) });
  }
  res.status(401).json({ error: 'Credenziali errate o account disabilitato' });
});

async function loginUser(email, plainPassword) {
  const user = db.prepare('SELECT id, email, team, password_hash FROM admin_logins WHERE email = ? AND active = 1')
    .get(email);

  if (!user) return null;

  const isValid = await bcrypt.compare(plainPassword, user.password_hash);
  return isValid ? { id: user.id, email: user.email, team: user.team } : null;
}

function generateToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email, team: user.team },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}

function verifyToken(token) {
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch {
    return null;
  }
}

app.get('/admin/matches', requireAdmin, (req, res) => {
  const matches = db.prepare('SELECT * FROM matches WHERE team = ? ORDER BY created_at DESC')
    .all(req.user.team);
  res.json(matches);
});

app.post('/admin/matches', requireAdmin, (req, res) => {
  const { title } = req.body;
  if (!title) return res.status(400).json({ error: 'Titolo richiesto' });

  const id = 'match_' + crypto.randomBytes(4).toString('hex');
  db.prepare('INSERT INTO matches (id, team, title, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, req.user.team, title, 'DRAFT', Date.now());
  res.json({ ok: true, id });
});

// Imposta stato partita (LIVE | ENDED | DRAFT) - una sola partita LIVE per squadra
app.patch('/admin/matches/:id/status', requireAdmin, (req, res) => {
  const { status } = req.body;
  const targetMatch = db.prepare('SELECT * FROM matches WHERE id = ? AND team = ?')
    .get(req.params.id, req.user.team);

  if (!targetMatch) return res.status(404).json({ error: 'Partita non trovata' });

  if (status === 'LIVE') {
    const prevLive = db.prepare("SELECT id FROM matches WHERE status = 'LIVE' AND team = ?")
      .all(req.user.team);
    db.prepare("UPDATE matches SET status = 'ENDED' WHERE status = 'LIVE' AND team = ?")
      .run(req.user.team);
    for (const m of prevLive) {
      rebuildLiveJsonForMatch(m.id, true);
    }
  }

  if (status === 'ENDED') {
    flushPendingVotes();
    buildFinalMatchJson(targetMatch.id);
    db.prepare('SELECT id FROM events WHERE match_id = ?').all(targetMatch.id)
      .forEach(e => {
        delete liveStats[e.id];
        activeEventsMeta.delete(e.id);
        eventVoters.delete(e.id);
      });
  }

  db.prepare('UPDATE matches SET status = ? WHERE id = ?').run(status, targetMatch.id);
  rebuildLiveJsonForMatch(targetMatch.id, true);
  res.json({ ok: true });
});

app.get('/admin/matches/:id', requireAdmin, (req, res) => {
  const match = db.prepare('SELECT * FROM matches WHERE id = ? AND team = ?')
    .get(req.params.id, req.user.team);
  if (!match) return res.status(404).json({ error: 'Partita non trovata' });

  const events = db.prepare('SELECT * FROM events WHERE match_id = ?').all(match.id)
    .map(e => ({ ...e, options: JSON.parse(e.options_json), stats: liveStats[e.id] || [] }));

  res.json({ match, events });
});

app.get('/admin/matches/:id/users', requireAdmin, (req, res) => {
  const match = db.prepare('SELECT * FROM matches WHERE id = ? AND team = ?')
    .get(req.params.id, req.user.team);
  if (!match) return res.status(404).json({ error: 'Partita non trovata' });

  const players = db.prepare(`
    SELECT pm.id, pm.user_id, u.nickname, u.email, pm.points
    FROM players_matches pm
    JOIN users u ON pm.user_id = u.id
    WHERE pm.match_id = ?
    ORDER BY pm.points DESC
  `).all(match.id);

  res.json({ players });
});

app.post('/admin/matches/:id/events', requireAdmin, (req, res) => {
  const match = db.prepare('SELECT id FROM matches WHERE id = ? AND team = ?')
    .get(req.params.id, req.user.team);
  if (!match) return res.status(404).json({ error: 'Partita non trovata' });

  const { type, question, options, durationSec } = req.body;
  const id = 'evt_' + crypto.randomBytes(4).toString('hex');
  db.prepare(`
    INSERT INTO events (id, match_id, type, question, options_json, duration_sec) 
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, match.id, type || 'QUIZ', question, JSON.stringify(options), durationSec || 20);
  res.json({ ok: true, id });
});

// Avvia evento in diretta (OPEN)
app.post('/admin/events/:id/start', requireAdmin, (req, res) => {
  const event = db.prepare(`
    SELECT e.* FROM events e
    JOIN matches m ON e.match_id = m.id
    WHERE e.id = ? AND m.team = ?
  `).get(req.params.id, req.user.team);

  if (!event) return res.status(404).json({ error: 'Evento non trovato' });

  if (resultsTimers.has(event.match_id)) {
    clearTimeout(resultsTimers.get(event.match_id));
    resultsTimers.delete(event.match_id);
  }

  for (const [evtId, meta] of activeEventsMeta.entries()) {
    if (meta.match_id === event.match_id) {
      activeEventsMeta.delete(evtId);
      eventVoters.delete(evtId);
    }
  }

  db.prepare("UPDATE events SET status = 'CLOSED' WHERE match_id = ? AND status IN ('OPEN', 'RESULTS')")
    .run(event.match_id);

  const options = JSON.parse(event.options_json);
  const now = Date.now();
  liveStats[event.id] = new Array(options.length).fill(0);

  db.prepare("UPDATE events SET status = 'OPEN', opened_at = ? WHERE id = ?")
    .run(now, event.id);

  activeEventsMeta.set(event.id, {
    id: event.id,
    match_id: event.match_id,
    status: 'OPEN',
    opened_at: now,
    duration_sec: event.duration_sec || 0,
    optionsCount: options.length
  });
  eventVoters.set(event.id, new Set());

  rebuildLiveJsonForMatch(event.match_id, true);
  res.json({ ok: true });
});

// Chiudi votazioni evento (CLOSED)
app.post('/admin/events/:id/close', requireAdmin, (req, res) => {
  const event = db.prepare(`
    SELECT e.* FROM events e
    JOIN matches m ON e.match_id = m.id
    WHERE e.id = ? AND m.team = ?
  `).get(req.params.id, req.user.team);

  if (!event) return res.status(404).json({ error: 'Evento non trovato' });

  activeEventsMeta.delete(event.id);
  eventVoters.delete(event.id);
  flushPendingVotes();

  db.prepare("UPDATE events SET status = 'CLOSED' WHERE id = ?").run(event.id);
  rebuildLiveJsonForMatch(event.match_id, true);
  res.json({ ok: true });
});

// Rivela risposta esatta e calcola i punti (RESULTS) -> dopo 15s nasconde activeEvent
app.post('/admin/events/:id/results', requireAdmin, (req, res) => {
  const { correctOption } = req.body;
  const event = db.prepare(`
    SELECT e.* FROM events e
    JOIN matches m ON e.match_id = m.id
    WHERE e.id = ? AND m.team = ?
  `).get(req.params.id, req.user.team);

  if (!event) return res.status(404).json({ error: 'Evento non trovato' });

  activeEventsMeta.delete(event.id);
  eventVoters.delete(event.id);
  flushPendingVotes();

  const calculateAndSave = db.transaction(() => {
    db.prepare("UPDATE events SET status = 'RESULTS', correct_option = ? WHERE id = ?")
      .run(correctOption ?? null, event.id);

    const maxDurationMs = (event.duration_sec || 20) * 1000;
    const openedAt = event.opened_at || 0;

    // 1. Calcola e salva i punti di tutti i 4.500 voti in UNA SOLA query
    if (event.type === 'POLL') {
      db.prepare('UPDATE votes SET points = 100 WHERE event_id = ?').run(event.id);
    } else if (event.type === 'QUIZ') {
      db.prepare(`
        UPDATE votes
        SET points = CASE
          WHEN choice = ? THEN CAST(ROUND(500.0 + 500.0 * MAX(0.0, 1.0 - (MAX(0, answered_at - ?) * 1.0 / ?))) AS INTEGER)
          ELSE 0
        END
        WHERE event_id = ?
      `).run(correctOption, openedAt, maxDurationMs, event.id);
    } else {
      db.prepare(`
        UPDATE votes
        SET points = CASE WHEN choice = ? THEN 1000 ELSE 0 END
        WHERE event_id = ?
      `).run(correctOption, event.id);
    }

    // 2. Aggiorna i totali dei giocatori sfruttando idx_votes_match_player
    db.prepare(`
      UPDATE players_matches
      SET points = COALESCE((
        SELECT SUM(points) FROM votes
        WHERE match_id = ? AND player_id = players_matches.user_id
      ), 0)
      WHERE match_id = ?
    `).run(event.match_id, event.match_id);
  });

  calculateAndSave();
  rebuildLiveJsonForMatch(event.match_id, true);

  if (resultsTimers.has(event.match_id)) {
    clearTimeout(resultsTimers.get(event.match_id));
  }

  const timerId = setTimeout(() => {
    db.prepare("UPDATE events SET status = 'ARCHIVED' WHERE id = ? AND status = 'RESULTS'")
      .run(event.id);
    rebuildLiveJsonForMatch(event.match_id, true);
    resultsTimers.delete(event.match_id);
  }, 15000);

  resultsTimers.set(event.match_id, timerId);
  res.json({ ok: true });
});

app.get('/admin/stats', requireAdmin, (req, res) => {
  let nPlayers = db.prepare(`SELECT COUNT(*) c FROM players_matches`).get().c;
  let nMatches = db.prepare(`SELECT COUNT(*) c FROM matches`).get().c;
  let nVotes = db.prepare(`SELECT COUNT(*) c FROM votes`).get().c;

  res.json({ nPlayers, nMatches, nVotes });
});

app.listen(PORT, () => {
  console.log(`Fantap API attiva su http://localhost:${PORT}`);
});