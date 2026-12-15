import { createHash, randomBytes } from 'node:crypto';
import { Router, json, type ErrorRequestHandler, type RequestHandler } from 'express';
import type { Pool, PoolClient } from 'pg';
import { getAccountAuthority, hashPassword, requireAuth, sessionUser, verifyPassword } from 'utarus';
import { withTransaction } from 'utarus/database';
import { browserSessionToken, getSession, requireDirectAccount } from '../../node_modules/utarus/dist/webapp/auth.js';
import { signupSmtp } from '../signup/notification.js';
import { signupLoginUrl } from '../signup/review.js';
import { signupSubmissions } from '../signup/submissions.js';
import { cooldownSeconds, passwordError, resetMinutes } from '../../webui/settings/security/rules.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const binding = (token: string, email: string, hash: string) =>
  digest(JSON.stringify([token, email.trim().toLowerCase(), hash]));

async function sendReset(email: string, link: string) {
  const { transport, from } = signupSmtp();
  try {
    const result = await transport.sendMail({
      from, to: { name: '', address: email }, subject: 'Reset your Velovest password',
      text: [
        'Use this link to reset your Velovest password.', '', link, '',
        `The link works once and expires in ${resetMinutes} minutes.`,
        'If you didn’t request this, you can ignore this email.',
      ].join('\n'),
    });
    if (!result.accepted.length || result.rejected.length) throw new Error('Delivery failed');
  } finally { transport.close(); }
}

// Serialize issuance and both password writes on the same account. The
// framework also locks this row before changing a profile or credential.
async function lockAccount(client: PoolClient, id: string) {
  const row = await client.query('SELECT id FROM utarus.users WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [id]);
  return row.rowCount === 1;
}

async function requestLink(pool: Pool, address: string) {
  const email = address.trim().toLowerCase();
  if (!email || process.env.UTARUS_ACCOUNTS_MODE && process.env.UTARUS_ACCOUNTS_MODE !== 'local') return;
  const url = new URL('/login/reset', signupLoginUrl());
  const token = randomBytes(32).toString('base64url');
  const recipient = await withTransaction(pool, async client => {
    const matches = await client.query('SELECT user_id FROM utarus.user_profiles WHERE lower(contact_email)=$1', [email]);
    if (matches.rowCount !== 1) return;
    const id = matches.rows[0].user_id;
    if (!await lockAccount(client, id)) return;
    const result = await client.query(`SELECT p.contact_email, c.password_hash
      FROM utarus.user_profiles p JOIN utarus.user_credentials c USING (user_id)
      WHERE p.user_id=$1 AND lower(p.contact_email)=$2`, [id, email]);
    if (result.rowCount !== 1) return;
    const { contact_email, password_hash } = result.rows[0];
    const addressDigest = digest(email);
    await client.query('DELETE FROM velovest_signup.password_resets WHERE address_digest=$1 AND expires_at<=clock_timestamp()', [addressDigest]);
    const issued = await client.query(`INSERT INTO velovest_signup.password_resets
      (user_id, token_digest, credential_binding, expires_at, address_digest)
      SELECT $1, $2, $3, statement_timestamp()+make_interval(mins => $4), $6
      WHERE NOT EXISTS (SELECT FROM velovest_signup.password_resets
        WHERE address_digest=$6 AND requested_at>clock_timestamp()-make_interval(secs => $5))`,
    [id, digest(token), binding(token, contact_email, password_hash), resetMinutes, cooldownSeconds, addressDigest]);
    if (issued.rowCount === 1) return contact_email as string;
  });
  if (recipient) {
    // Fragments never enter the HTTP request line, referrer or access logs.
    url.hash = token;
    await sendReset(recipient, url.href);
  }
}

type Proof = { kind: 'change'; id: string; current: string } | { kind: 'reset'; token: string };
async function replacePassword(pool: Pool, proof: Proof, password: string, confirmation: string) {
  if (process.env.UTARUS_ACCOUNTS_MODE && process.env.UTARUS_ACCOUNTS_MODE !== 'local') return 'failed';
  return withTransaction(pool, async client => {
    const tokenDigest = proof.kind === 'reset' ? digest(proof.token) : undefined;
    const id = proof.kind === 'change' ? proof.id : (await client.query(
      'SELECT user_id FROM velovest_signup.password_resets WHERE token_digest=$1', [tokenDigest])).rows[0]?.user_id;
    const denied = proof.kind === 'change' ? 'failed' : 'invalid';
    if (!id || !await lockAccount(client, id)) return denied;
    const users = getAccountAuthority().users;
    const { state, revision } = await users.readByIdInTransaction(client, id);
    const previous = state.user.password_hash;
    if (!previous) return denied;
    if (proof.kind === 'change') {
      if (!await verifyPassword(proof.current, previous)) return 'failed';
    } else {
      // Re-read after acquiring the account lock. A concurrent change,
      // reset or email reassignment invalidates every prior proof.
      const valid = await client.query(`SELECT FROM velovest_signup.password_resets
        WHERE user_id=$1 AND token_digest=$2 AND credential_binding=$3 AND expires_at>clock_timestamp()`,
      [id, tokenDigest, binding(proof.token, state.profile.contact_email, previous)]);
      if (valid.rowCount !== 1) return 'invalid';
    }
    const error = passwordError(password, confirmation);
    if (error) return error;
    // Compare through login verification as well as literal equality.
    if (await verifyPassword(password, previous)) return 'same';
    state.user.password_hash = await hashPassword(password);
    state.log.push({ ts: new Date().toISOString().slice(0, 10),
      action: proof.kind === 'reset' ? 'password_reset' : 'password_changed' });
    await users.updateInTransaction(client, state, revision);
    // Keep the original deadline for cooldown accounting, but destroy every
    // outstanding binding in the same transaction that rotates the hash.
    await client.query("UPDATE velovest_signup.password_resets SET credential_binding='' WHERE user_id=$1", [id]);
    if (proof.kind === 'reset') {
      await client.query('DELETE FROM utarus.web_sessions WHERE user_id=$1', [id]);
    }
    return null;
  });
}

const sameOrigin: RequestHandler = (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  const host = req.get('host'), origin = req.get('origin'), site = req.get('sec-fetch-site');
  if (!host || !origin || ![`https://${host}`, `http://${host}`].includes(origin) || (site && site !== 'same-origin')) {
    res.status(403).json({ error: 'forbidden' });
  } else if (!req.is('application/json')) {
    res.status(415).json({ error: 'json_required' });
  } else next();
};

export function passwordRouter() {
  const pool = () => signupSubmissions().pool;
  const router = Router();
  const body = json({ limit: Infinity });
  const save = (proof: (req: Parameters<RequestHandler>[0]) => Proof): RequestHandler => async (req, res) => {
    const error = await replacePassword(pool(), proof(req), req.body?.new_password, req.body?.confirm_password);
    if (error) res.status(400).json({ error });
    else res.json({ ok: true });
  };
  // Utarus also accepts portal and link tokens on ordinary API requests.
  // Require the signed-in browser session for credential changes.
  const session: RequestHandler = async (req, res, next) => {
    const cookie = browserSessionToken(req);
    const id = sessionUser(req).userId;
    if (!cookie || !id || (await getSession(cookie))?.userId !== id) {
      res.status(401).json({ error: 'failed' });
    } else next();
  };
  router.post('/profile/password', sameOrigin, requireAuth, requireDirectAccount, session, body, save(req => ({
    kind: 'change', id: sessionUser(req).userId!,
    current: typeof req.body?.current_password === 'string' ? req.body.current_password : '',
  })));
  router.post('/password/request', sameOrigin, body, (req, res) => {
    // Finish the identical public response before any account lookup or SMTP work.
    res.json({ ok: true });
    if (typeof req.body?.email === 'string') {
      void requestLink(pool(), req.body.email).catch(() => console.error('[password reset] Delivery unavailable'));
    }
  });
  router.post('/password/reset', sameOrigin, body, save(req => ({
    kind: 'reset', token: typeof req.body?.token === 'string' ? req.body.token : '',
  })));
  // Body parser errors may carry the submitted JSON. Never forward them to a logger.
  const failed: ErrorRequestHandler = (error, _req, res, _next) => {
    if (!res.headersSent) res.status(error instanceof SyntaxError ? 400 : 500).json({ error: 'failed' });
  };
  router.use(failed);
  return router;
}
