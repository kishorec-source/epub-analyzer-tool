import { createHash } from 'node:crypto';
import { Router } from 'express';
import { config } from '../config.js';
import { constantTimeEqual, getDiscovery, getOidcClientSecret, randomToken, sha256, userFromClaims, verifyIdToken, cookie } from '../auth.js';
import { pool } from '../db.js';
import { asyncHandler, HttpError } from '../errors.js';

export const authRouter = Router();
authRouter.get('/login', asyncHandler(async (request, response) => {
  if (config.AUTH_MODE === 'development') { response.redirect('/'); return; }
  if (!config.OIDC_CALLBACK_URL || !config.OIDC_CLIENT_ID) throw new HttpError(503, 'OIDC callback is not configured');
  const metadata = await getDiscovery();
  const state = randomToken(); const nonce = randomToken(); const verifier = randomToken(48);
  await pool.query('INSERT INTO oidc_transactions(state,code_verifier,nonce) VALUES($1,$2,$3)', [state, verifier, nonce]);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const url = new URL(metadata.authorization_endpoint);
  url.search = new URLSearchParams({ client_id: config.OIDC_CLIENT_ID, redirect_uri: config.OIDC_CALLBACK_URL, response_type: 'code', scope: 'openid profile email', state, nonce, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
  response.redirect(url.href);
}));

authRouter.get('/callback', asyncHandler(async (request, response) => {
  const code = String(request.query.code ?? ''); const state = String(request.query.state ?? '');
  if (!code || !state || !config.OIDC_CALLBACK_URL || !config.OIDC_CLIENT_ID) throw new HttpError(400, 'Invalid callback');
  const transaction = await pool.query('DELETE FROM oidc_transactions WHERE state=$1 AND created_at>now()-interval \'10 minutes\' RETURNING code_verifier,nonce', [state]);
  if (!transaction.rowCount) throw new HttpError(400, 'Login transaction expired');
  const metadata = await getDiscovery();
  const params = new URLSearchParams({ grant_type: 'authorization_code', code, client_id: config.OIDC_CLIENT_ID, redirect_uri: config.OIDC_CALLBACK_URL, code_verifier: transaction.rows[0].code_verifier });
  const clientSecret = await getOidcClientSecret(); if (clientSecret) params.set('client_secret', clientSecret);
  const tokenResponse = await fetch(metadata.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params });
  if (!tokenResponse.ok) throw new HttpError(401, 'Identity provider rejected login');
  const tokens = await tokenResponse.json() as { id_token?: string };
  if (!tokens.id_token) throw new HttpError(401, 'Identity provider returned no ID token');
  const claims = await verifyIdToken(tokens.id_token);
  if (!constantTimeEqual(String(claims.nonce ?? ''), transaction.rows[0].nonce)) throw new HttpError(401, 'OIDC nonce mismatch');
  const user = await userFromClaims(claims, claims.iss, claims.sub);
  const token = randomToken(48);
  await pool.query('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval \'8 hours\')', [sha256(token), user.id]);
  response.cookie('titan_session', token, { httpOnly: true, sameSite: 'lax', secure: config.NODE_ENV === 'production', maxAge: 8 * 60 * 60 * 1000, path: '/' });
  response.redirect('/');
}));

authRouter.post('/logout', asyncHandler(async (request, response) => {
  const token = cookie(request, 'titan_session'); if (token) await pool.query('DELETE FROM sessions WHERE token_hash=$1', [sha256(token)]);
  response.clearCookie('titan_session', { path: '/' }).status(204).end();
}));
