import type { Context, Next } from 'hono';
import { verifyToken, loadUser, type AuthUser, type Role } from '../lib/auth.js';

/**
 * Single place where auth + role checks live. Every protected route uses
 * requireAuth / requireRole — no ad-hoc role checks scattered across handlers.
 */
declare module 'hono' {
  interface ContextVariableMap {
    user: AuthUser;
  }
}

function bearer(c: Context): string | null {
  const h = c.req.header('authorization');
  if (h?.startsWith('Bearer ')) return h.slice(7);
  return null;
}

export async function requireAuth(c: Context, next: Next): Promise<Response | void> {
  const token = bearer(c);
  if (!token) return c.json({ error: 'missing bearer token' }, 401);
  const payload = verifyToken(token);
  if (!payload) return c.json({ error: 'invalid or expired token' }, 401);
  const user = await loadUser(payload.sub);
  if (!user) return c.json({ error: 'user not found' }, 401);
  c.set('user', user);
  await next();
}

export function requireRole(...roles: Role[]) {
  return async (c: Context, next: Next): Promise<Response | void> => {
    const user = c.get('user');
    if (!user) return c.json({ error: 'unauthenticated' }, 401);
    if (!roles.includes(user.role)) {
      return c.json({ error: `requires role: ${roles.join(' or ')}` }, 403);
    }
    await next();
  };
}
