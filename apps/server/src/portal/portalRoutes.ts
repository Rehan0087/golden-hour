import cookie from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/database.ts';
import type { RuleDocument } from '../documents/ruleTypes.ts';
import { SESSION_HOURS, signIn, signOut, signUp, userOfSession, type User } from './accounts.ts';
import { linkedCaseIds, loadStoredCases } from './caseRecords.ts';
import { LoginLimiter } from './loginLimiter.ts';
import { caseSummary, caseView, mayOpen, ownFreezes } from './visibility.ts';

declare module 'fastify' {
  interface FastifyRequest { user: User }
}

const COOKIE = 'session';
const BANKS = ['BCB', 'DOEL', 'NEON', 'OHB', 'SKY'] as const;
const SignUp = z.object({ email: z.email(), name: z.string().trim().min(2).max(80), password: z.string().min(10).max(200), bank: z.enum(BANKS) });
const SignIn = z.object({ email: z.string().max(200), password: z.string().max(200) });
const Notice = z.object({ title: z.string().trim().min(3).max(120), body: z.string().trim().min(3).max(2_000) });
const Correction = z.object({ accountId: z.string(), verdict: z.enum(['HONEST', 'STOLEN']), reason: z.string().trim().min(5).max(500) });

interface Options {
  db: Database;
  library: RuleDocument[];
  isSecure: boolean;
}

/** Everything the web pages use. Each request is checked here, whatever the page shows. */
export async function addPortalRoutes(app: FastifyInstance, { db, library, isSecure }: Options): Promise<void> {
  await app.register(cookie);
  // An address can be faked behind a proxy, so each email has a limit of its own too.
  const perVisitor = new LoginLimiter(10), perEmail = new LoginLimiter(40), signUps = new LoginLimiter(20);
  const ruleQuotes = new Map(library.map((document) => [document.id, document.reading.rules.filter((rule) => rule.action === 'FREEZE').map((rule) => rule.quote).join(' … ')]));
  const cookieOptions = { path: '/', httpOnly: true, sameSite: 'strict', secure: isSecure, maxAge: SESSION_HOURS * 3600 } as const;

  const signedIn = async (request: FastifyRequest, reply: FastifyReply) => {
    const token = request.cookies[COOKIE];
    const user = token ? await userOfSession(db, token) : null;
    if (!user) return reply.code(401).send({ error: 'Please sign in.' });
    request.user = user;
  };
  const openPortal = async (request: FastifyRequest, reply: FastifyReply) => {
    await signedIn(request, reply);
    if (!reply.sent && request.user.access !== 'OPEN') return reply.code(403).send({ error: 'Your portal is not open.', access: request.user.access });
  };
  const adminOnly = async (request: FastifyRequest, reply: FastifyReply) => {
    await signedIn(request, reply);
    if (!reply.sent && request.user.role !== 'ADMIN') return reply.code(403).send({ error: 'Only for the administrator.' });
  };
  const officerOnly = async (request: FastifyRequest, reply: FastifyReply) => {
    await openPortal(request, reply);
    if (!reply.sent && !request.user.bank) return reply.code(403).send({ error: "Only for a bank's officers." });
  };

  app.post('/api/signup', async (request, reply) => {
    const person = SignUp.safeParse(request.body);
    if (!person.success) return reply.code(400).send({ error: problem(person.error) });
    if (!signUps.allows(request.ip)) return reply.code(429).send({ error: 'Too many sign-ups from here. Wait 10 minutes and try again.' });
    // The answer is the same for a known email, so that nobody can test who has an account.
    await signUp(db, person.data);
    return { ok: true };
  });

  app.post('/api/login', async (request, reply) => {
    const login = SignIn.safeParse(request.body);
    if (!login.success) return reply.code(400).send({ error: 'Enter your email and password.' });
    const email = login.data.email.toLowerCase();
    if (!perVisitor.allows(`${request.ip} ${email}`) || !perEmail.allows(email)) return reply.code(429).send({ error: 'Too many tries. Wait 10 minutes and try again.' });
    const token = await signIn(db, login.data.email, login.data.password);
    if (!token) return reply.code(401).send({ error: 'The email or password is wrong.' });
    reply.setCookie(COOKIE, token, cookieOptions);
    return userOfSession(db, token);
  });

  app.post('/api/logout', async (request, reply) => {
    if (request.cookies[COOKIE]) await signOut(db, request.cookies[COOKIE]);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/me', { preHandler: signedIn }, async (request) => request.user);

  app.get('/api/cases', { preHandler: openPortal }, async (request) => {
    const cases = await loadStoredCases(db, {}, ruleQuotes);
    return cases.filter((stored) => mayOpen(stored, request.user.bank)).map((stored) => caseSummary(stored, request.user.bank));
  });

  app.get<{ Params: { id: string } }>('/api/cases/:id', { preHandler: openPortal }, async (request, reply) => {
    const stored = await findCase(request.params.id, request.user);
    // A case of other banks looks exactly like one that doesn't exist.
    if (!stored) return reply.code(404).send({ error: 'There is no such case for your bank.' });
    const linkedIds = await linkedCaseIds(db, stored.caseUid);
    const linked = linkedIds.length ? await loadStoredCases(db, { caseUids: linkedIds }, ruleQuotes) : [];
    return caseView(stored, request.user.bank, linked);
  });

  app.post<{ Params: { id: string } }>('/api/cases/:id/corrections', { preHandler: officerOnly }, async (request, reply) => {
    const correction = Correction.safeParse(request.body);
    if (!correction.success) return reply.code(400).send({ error: problem(correction.error) });
    const stored = await findCase(request.params.id, request.user);
    const { accountId, verdict, reason } = correction.data;
    const view = stored && caseView(stored, request.user.bank, []);
    const isShown = view && [...view.accounts, ...view.reviews].some((entry) => entry.accountId === accountId);
    const decided = stored?.result?.kind === 'THEFT' ? stored.result.accounts.find((account) => account.accountId === accountId) : stored?.result?.freezes.find((freeze) => freeze.accountId === accountId);
    if (!stored || !isShown || !decided) return reply.code(404).send({ error: 'Your bank has no decision about this account in this case.' });
    await db.query(
      `INSERT INTO corrections (case_uid, account_id, bank, user_id, verdict, reason, kind, account_type, signals) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (case_uid, account_id) DO UPDATE SET verdict = excluded.verdict, reason = excluded.reason, user_id = excluded.user_id, created_at = now()`,
      [stored.caseUid, accountId, request.user.bank, request.user.userId, verdict, reason, stored.kind, decided.type, decided.basis]);
    return { ok: true };
  });

  app.get('/api/freezes', { preHandler: openPortal }, async (request) => {
    const cases = await loadStoredCases(db, {}, ruleQuotes);
    return cases.flatMap((stored) => ownFreezes(stored, request.user.bank).map((freeze) => ({ ...freeze, caseUid: stored.caseUid, run: stored.run.runId })));
  });

  app.get('/api/documents', { preHandler: openPortal }, async (request) => (await db.query(
    `SELECT id, issuer, title, effective::text, replaces, pdf IS NOT NULL AS "isPdf",
       EXISTS (SELECT 1 FROM documents n WHERE n.replaces = d.id AND n.effective <= current_date) AS "isReplaced"
     FROM documents d WHERE $1::text IS NULL OR issuer IN ($1, 'CITY') ORDER BY effective DESC, id`, [request.user.bank])).rows);

  app.get<{ Params: { id: string } }>('/api/documents/:id', { preHandler: openPortal }, async (request, reply) => {
    const found = (await db.query(
      `SELECT id, issuer, title, effective::text, replaces, body, pdf IS NOT NULL AS "isPdf" FROM documents WHERE id = $1 AND ($2::text IS NULL OR issuer IN ($2, 'CITY'))`,
      [request.params.id, request.user.bank])).rows[0];
    return found ?? reply.code(404).send({ error: 'There is no such document for your bank.' });
  });

  app.get<{ Params: { id: string } }>('/api/documents/:id/pdf', { preHandler: openPortal }, async (request, reply) => {
    const found = (await db.query(`SELECT pdf FROM documents WHERE id = $1 AND ($2::text IS NULL OR issuer IN ($2, 'CITY'))`, [request.params.id, request.user.bank])).rows[0];
    if (!found?.pdf) return reply.code(404).send({ error: 'There is no such PDF for your bank.' });
    return reply.type('application/pdf').send(found.pdf);
  });

  app.get('/api/notices', { preHandler: officerOnly }, async (request) => (await db.query(
    `SELECT n.id::int, n.title, n.body, n.updated_at AS "updatedAt", u.name AS "writtenBy" FROM notices n LEFT JOIN users u ON u.user_id = n.written_by WHERE n.bank = $1 ORDER BY n.updated_at DESC`, [request.user.bank])).rows);

  app.post('/api/notices', { preHandler: officerOnly }, async (request, reply) => {
    const notice = Notice.safeParse(request.body);
    if (!notice.success) return reply.code(400).send({ error: problem(notice.error) });
    await db.query('INSERT INTO notices (bank, title, body, written_by) VALUES ($1, $2, $3, $4)', [request.user.bank, notice.data.title, notice.data.body, request.user.userId]);
    return { ok: true };
  });

  app.put<{ Params: { id: string } }>('/api/notices/:id', { preHandler: officerOnly }, async (request, reply) => {
    const notice = Notice.safeParse(request.body);
    if (!notice.success) return reply.code(400).send({ error: problem(notice.error) });
    const changed = await db.query('UPDATE notices SET title = $3, body = $4, written_by = $5, updated_at = now() WHERE id = $1 AND bank = $2',
      [idOf(request.params.id), request.user.bank, notice.data.title, notice.data.body, request.user.userId]);
    return changed.rowCount ? { ok: true } : reply.code(404).send({ error: 'This notice no longer exists.' });
  });

  app.delete<{ Params: { id: string } }>('/api/notices/:id', { preHandler: officerOnly }, async (request, reply) => {
    const removed = await db.query('DELETE FROM notices WHERE id = $1 AND bank = $2', [idOf(request.params.id), request.user.bank]);
    return removed.rowCount ? { ok: true } : reply.code(404).send({ error: 'This notice no longer exists.' });
  });

  app.get('/api/admin/overview', { preHandler: adminOnly }, async () => {
    const rows = async (sql: string) => (await db.query(sql)).rows;
    const [banks, signUps, cost, purposes, failedEvents, failedActions, failedCalls, runs] = await Promise.all([
      rows(`SELECT b.bank, b.name, b.status, (SELECT count(*)::int FROM users u WHERE u.bank = b.bank AND u.is_approved) AS officers FROM banks b ORDER BY b.name`),
      rows(`SELECT u.user_id AS "userId", u.name, u.email, b.name AS "bankName", u.created_at AS "createdAt" FROM users u JOIN banks b USING (bank) WHERE NOT u.is_approved ORDER BY u.created_at`),
      rows(`SELECT coalesce(sum(cost_usd), 0)::float AS total, count(*)::int AS calls, count(error)::int AS failed FROM llm_calls`),
      rows(`SELECT purpose, model, count(*)::int AS calls, sum(cost_usd)::float AS cost, round(avg(duration_ms))::int AS "averageMs" FROM llm_calls GROUP BY purpose, model ORDER BY sum(cost_usd) DESC`),
      rows(`SELECT r.run_id AS run, e.received_at AS at, 'Event not handled: ' || e.kind AS what, e.last_error AS why FROM events e JOIN runs r USING (run_uid) WHERE e.status = 'FAILED' ORDER BY e.received_at DESC LIMIT 50`),
      rows(`SELECT r.run_id AS run, a.planned_at AS at, 'Bank action: ' || a.key AS what, coalesce(a.result->>'reason', a.error) AS why
            FROM actions a JOIN cases c USING (case_uid) JOIN runs r USING (run_uid) WHERE a.status IN ('FAILED', 'UNKNOWN') OR a.error IS NOT NULL OR a.result->>'status' IN ('REJECTED', 'REFUSED') ORDER BY a.planned_at DESC LIMIT 50`),
      rows(`SELECT r.run_id AS run, l.called_at AS at, 'AI request: ' || l.purpose AS what, l.error AS why FROM llm_calls l LEFT JOIN runs r USING (run_uid) WHERE l.error IS NOT NULL ORDER BY l.called_at DESC LIMIT 50`),
      rows(`SELECT r.run_id AS run, r.status, r.created_at AS at, (SELECT count(*)::int FROM events e WHERE e.run_uid = r.run_uid AND e.kind = 'MESSAGE') AS messages,
              (SELECT count(*)::int FROM cases c WHERE c.run_uid = r.run_uid) AS cases, (SELECT count(*)::int FROM cases c WHERE c.run_uid = r.run_uid AND c.closed_at IS NOT NULL) AS closed,
              (SELECT coalesce(sum(f.amount), 0)::int FROM freezes f WHERE f.run_uid = r.run_uid AND f.status = 'ACTIVE') AS frozen,
              (SELECT coalesce(sum(l.cost_usd), 0)::float FROM llm_calls l WHERE l.run_uid = r.run_uid) AS cost
            FROM runs r ORDER BY r.created_at DESC LIMIT 12`),
    ]);
    const failures = [...failedEvents, ...failedActions, ...failedCalls].sort((a, b) => Number(b.at) - Number(a.at)).slice(0, 60);
    return { banks, signUps, cost: cost[0], purposes, failures, runs };
  });

  app.post<{ Params: { bank: string; change: string } }>('/api/admin/banks/:bank/:change', { preHandler: adminOnly }, async (request, reply) => {
    const status = { approve: 'APPROVED', suspend: 'SUSPENDED' }[request.params.change];
    if (!status) return reply.code(404).send({ error: 'A bank can be approved or suspended.' });
    const changed = await db.query('UPDATE banks SET status = $2, changed_at = now() WHERE bank = $1', [request.params.bank, status]);
    return changed.rowCount ? { ok: true } : reply.code(404).send({ error: 'There is no such bank.' });
  });

  app.post<{ Params: { id: string; change: string } }>('/api/admin/signups/:id/:change', { preHandler: adminOnly }, async (request, reply) => {
    const { id, change } = request.params;
    if (!z.uuid().safeParse(id).success || !['approve', 'reject'].includes(change)) return reply.code(404).send({ error: 'There is no such sign-up.' });
    if (change === 'reject') {
      await db.query('DELETE FROM users WHERE user_id = $1 AND NOT is_approved', [id]);
      await db.query(`UPDATE banks b SET status = 'NOT_JOINED' WHERE status = 'PENDING' AND NOT EXISTS (SELECT 1 FROM users u WHERE u.bank = b.bank)`);
      return { ok: true };
    }
    const approved = (await db.query('UPDATE users SET is_approved = true WHERE user_id = $1 RETURNING bank', [id])).rows[0];
    if (!approved) return reply.code(404).send({ error: 'There is no such sign-up.' });
    // A suspended bank stays suspended: letting it back in is a decision of its own.
    await db.query(`UPDATE banks SET status = 'APPROVED', changed_at = now() WHERE bank = $1 AND status IN ('NOT_JOINED', 'PENDING')`, [approved.bank]);
    return { ok: true };
  });

  async function findCase(id: string, user: User) {
    if (!z.uuid().safeParse(id).success) return null;
    const [stored] = await loadStoredCases(db, { caseUids: [id] }, ruleQuotes);
    return stored && mayOpen(stored, user.bank) ? stored : null;
  }
}

function idOf(text: string): number {
  return /^\d{1,9}$/.test(text) ? Number(text) : -1;
}

function problem(error: z.ZodError): string {
  const first = error.issues[0]!;
  return `${String(first.path[0] ?? 'Form')}: ${first.message}`;
}
