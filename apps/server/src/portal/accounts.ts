import type { Database } from '../db/database.ts';
import { hashPassword, hashToken, isPassword, newSessionToken } from './passwords.ts';

export interface User {
  userId: string;
  email: string;
  name: string;
  role: 'ADMIN' | 'OFFICER';
  bank: string | null;
  bankName: string | null;
  /** What the person may do now: an officer needs both their own and their bank's approval. */
  access: 'OPEN' | 'WAITING' | 'SUSPENDED';
}

export const SESSION_HOURS = 12;

const USER_COLUMNS = `u.user_id AS "userId", u.email, u.name, u.role, u.bank, b.name AS "bankName",
  CASE WHEN u.role = 'ADMIN' THEN 'OPEN' WHEN b.status = 'SUSPENDED' THEN 'SUSPENDED'
       WHEN u.is_approved AND b.status = 'APPROVED' THEN 'OPEN' ELSE 'WAITING' END AS access`;

/** Returns false when the email is taken. */
export async function signUp(db: Database, person: { email: string; name: string; password: string; bank: string }): Promise<boolean> {
  const added = await db.query(
    `INSERT INTO users (email, name, password_hash, role, bank) VALUES (lower($1), $2, $3, 'OFFICER', $4) ON CONFLICT (email) DO NOTHING`,
    [person.email, person.name, await hashPassword(person.password), person.bank]);
  if (added.rowCount) await db.query(`UPDATE banks SET status = 'PENDING', changed_at = now() WHERE bank = $1 AND status = 'NOT_JOINED'`, [person.bank]);
  return added.rowCount === 1;
}

const NOBODY = await hashPassword('no such user');

/** Returns a session token, or null. It takes equally long whether or not the email exists. */
export async function signIn(db: Database, email: string, password: string): Promise<string | null> {
  const found = (await db.query('SELECT user_id, password_hash FROM users WHERE email = lower($1)', [email])).rows[0];
  if (!await isPassword(password, found?.password_hash ?? NOBODY) || !found) return null;
  const { token, hash } = newSessionToken();
  await db.query(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(hours => $3))`, [hash, found.user_id, SESSION_HOURS]);
  await db.query('DELETE FROM sessions WHERE expires_at < now()');
  return token;
}

export async function signOut(db: Database, token: string): Promise<void> {
  await db.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
}

/** Read from the database on every request, so that a suspension works at once. */
export async function userOfSession(db: Database, token: string): Promise<User | null> {
  const found = await db.query(
    `SELECT ${USER_COLUMNS} FROM sessions s JOIN users u USING (user_id) LEFT JOIN banks b ON b.bank = u.bank WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)]);
  return found.rows[0] ?? null;
}

export interface FirstLogin {
  email: string;
  name: string;
  password: string;
  bank: string | null;
}

/** Creates the logins given in environment variables, or updates their passwords. Their banks count as approved. */
export async function createFirstLogins(db: Database, logins: FirstLogin[]): Promise<void> {
  for (const { email, name, password, bank } of logins) {
    await db.query(
      `INSERT INTO users (email, name, password_hash, role, bank, is_approved) VALUES (lower($1), $2, $3, $4, $5, true)
       ON CONFLICT (email) DO UPDATE SET password_hash = excluded.password_hash`,
      [email, name, await hashPassword(password), bank ? 'OFFICER' : 'ADMIN', bank]);
    // A bank that an admin has suspended stays suspended after a restart.
    if (bank) await db.query(`UPDATE banks SET status = 'APPROVED', changed_at = now() WHERE bank = $1 AND status IN ('NOT_JOINED', 'PENDING')`, [bank]);
  }
}
