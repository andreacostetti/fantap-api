import Database from 'better-sqlite3';
import bcrypt from 'bcrypt';

const [,, name, surname, team, email, password] = process.argv;

if (!email || !password || !name || !team || !surname) {
  console.error('Uso: node add-user.js <name> <surname> <team> <email> <password>');
  process.exit(1);
}

const db = new Database('fantap.db');
const hash = await bcrypt.hash(password, 12);

try {
  const stmt = db.prepare('INSERT INTO admin_logins (name, surname, team, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)');
  const info = stmt.run(name, surname, team, email, hash);
  console.log(`Utente creato con successo (ID: ${info.lastInsertRowid})`);
} catch (err) {
  console.error('Errore:', err.message);
}