import type { FastifyRequest } from 'fastify';
import type { AuthenticatedUser, Role } from './types.js';

const permissions: Record<Role, Set<string>> = {
  admin: new Set(['analyze:create', 'analyze:read', 'finding:update', 'settings:manage', 'users:manage']),
  editor: new Set(['analyze:create', 'analyze:read', 'finding:update']),
  support: new Set(['analyze:read', 'finding:update']),
  viewer: new Set(['analyze:read']),
};

export function developmentUser(request: FastifyRequest): AuthenticatedUser {
  // Production must replace this development identity with a verified generic OIDC ID token/session.
  const email = request.headers['x-user-email'];
  const role = request.headers['x-user-role'];
  const validRole = role === 'admin' || role === 'editor' || role === 'support' || role === 'viewer' ? role : 'admin';
  return { id: typeof email === 'string' ? email : 'local-admin', email: typeof email === 'string' ? email : 'admin@localhost', name: 'Local Admin', role: validRole };
}

export function authorize(request: FastifyRequest, permission: string): AuthenticatedUser {
  const user = developmentUser(request);
  if (!permissions[user.role].has(permission)) throw Object.assign(new Error('Forbidden'), { statusCode: 403 });
  return user;
}
