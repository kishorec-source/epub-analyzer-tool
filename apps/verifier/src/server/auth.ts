import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { createRemoteJWKSet, decodeJwt, jwtVerify } from 'jose';
import type { Role, User } from '../shared/contracts.js';
import { roles } from '../shared/contracts.js';
import { config } from './config.js';
import { pool } from './db.js';
import { HttpError } from './errors.js';
import { readSecretJson } from './services/secrets.js';

const permissions: Record<Role, Set<string>> = {
  admin: new Set(['analyses:create', 'analyses:read', 'analyses:delete', 'reports:export', 'reports:annotate', 'users:manage']),
  editor: new Set(['analyses:create', 'analyses:read', 'reports:export', 'reports:annotate']),
  support: new Set(['analyses:read', 'reports:export', 'reports:annotate']),
  viewer: new Set(['analyses:read']),
};

declare global { namespace Express { interface Request { user?: User } } }

export async function authenticate(request: Request, _response: Response, next: NextFunction): Promise<void> {
  try {
    request.user = config.AUTH_MODE === 'development' ? await developmentUser(request) : await productionUser(request);
    next();
  } catch (error) { next(error); }
}
export function requirePermission(permission: string) {
  return (request: Request, _response: Response, next: NextFunction) => {
    if (!request.user || !permissions[request.user.role].has(permission)) next(new HttpError(403, 'Forbidden')); else next();
  };
}

async function developmentUser(request: Request): Promise<User> {
  if (config.NODE_ENV === 'production') throw new HttpError(503, 'Development authentication is disabled');
  const email = String(request.headers['x-user-email'] ?? 'admin@localhost');
  const candidate = String(request.headers['x-user-role'] ?? 'admin');
  const role = roles.includes(candidate as Role) ? candidate as Role : 'admin';
  const row = await pool.query(`INSERT INTO users(subject,issuer,email,name,role) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(issuer,subject) DO UPDATE SET email=EXCLUDED.email, role=EXCLUDED.role RETURNING id,email,name,role`, ['local-user', 'development', email, 'Local user', role]);
  return row.rows[0] as User;
}

async function productionUser(request: Request): Promise<User> {
  const bearer = request.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
  if (bearer) return verifyBearer(bearer);
  const sessionToken = cookie(request, 'titan_session');
  if (!sessionToken) throw new HttpError(401, 'Authentication required');
  const hash = sha256(sessionToken);
  const result = await pool.query(`SELECT u.id,u.email,u.name,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()`, [hash]);
  if (!result.rowCount) throw new HttpError(401, 'Session expired');
  return result.rows[0] as User;
}

export async function verifyBearer(token: string): Promise<User> {
  const payload = await verifyIdToken(token);
  return userFromClaims(payload, payload.iss!, payload.sub!);
}
export async function verifyIdToken(token: string): Promise<Record<string, unknown> & { iss: string; sub: string }> {
  if (!config.OIDC_ISSUER_URL || !config.OIDC_CLIENT_ID) throw new HttpError(503, 'OIDC is not configured');
  const metadata = await getDiscovery();
  const jwks = createRemoteJWKSet(new URL(metadata.jwks_uri));
  const { payload } = await jwtVerify(token, jwks, { issuer: config.OIDC_ISSUER_URL, audience: config.OIDC_CLIENT_ID });
  if (typeof payload.iss !== 'string' || typeof payload.sub !== 'string') throw new HttpError(401, 'Invalid identity token');
  return payload as Record<string, unknown> & { iss: string; sub: string };
}
export async function userFromClaims(claims: Record<string, unknown>, issuer: string, subject: string): Promise<User> {
  const email = typeof claims.email === 'string' ? claims.email : `${subject}@unknown.invalid`;
  const name = typeof claims.name === 'string' ? claims.name : email;
  const rawRoles = claimValue(claims, config.OIDC_ROLE_CLAIM);
  const roleClaim = Array.isArray(rawRoles) ? rawRoles.map(String) : [String(rawRoles ?? '')];
  const existing = await pool.query('SELECT id,email,name,role FROM users WHERE issuer=$1 AND subject=$2', [issuer, subject]);
  const role: Role = existing.rowCount ? existing.rows[0].role : roleClaim.includes(config.OIDC_ADMIN_ROLE) ? 'admin' : 'viewer';
  const result = await pool.query(`INSERT INTO users(subject,issuer,email,name,role) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(issuer,subject) DO UPDATE SET email=EXCLUDED.email,name=EXCLUDED.name,updated_at=now()
    RETURNING id,email,name,role`, [subject, issuer, email, name, role]);
  return result.rows[0] as User;
}

interface Discovery { authorization_endpoint: string; token_endpoint: string; jwks_uri: string; issuer: string }
let discoveryPromise: Promise<Discovery> | undefined;
export async function getDiscovery(): Promise<Discovery> {
  if (!config.OIDC_ISSUER_URL) throw new HttpError(503, 'OIDC issuer is not configured');
  discoveryPromise ??= fetch(new URL('.well-known/openid-configuration', `${config.OIDC_ISSUER_URL.replace(/\/$/, '')}/`)).then(async (response) => {
    if (!response.ok) throw new Error(`OIDC discovery returned HTTP ${response.status}`);
    const value = await response.json() as Discovery;
    if (value.issuer !== config.OIDC_ISSUER_URL) throw new Error('OIDC issuer metadata mismatch');
    return value;
  });
  return discoveryPromise;
}
export async function getOidcClientSecret(): Promise<string | undefined> {
  if (!config.OIDC_CLIENT_SECRET_ARN) return undefined;
  const secret = await readSecretJson(config.OIDC_CLIENT_SECRET_ARN);
  if (typeof secret.clientSecret !== 'string') throw new Error('OIDC secret must contain clientSecret');
  return secret.clientSecret;
}
export function sha256(value: string): string { return createHash('sha256').update(value).digest('hex'); }
export function randomToken(bytes = 32): string { return randomBytes(bytes).toString('base64url'); }
export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
export function cookie(request: Request, name: string): string | undefined {
  const match = request.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : undefined;
}
function claimValue(claims: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined, claims);
}
