import crypto from 'node:crypto';
import { config } from '../config/index.js';
import { pool } from '../db/pool.js';

/**
 * Real authentication with roles. Passwords are scrypt-hashed; sessions are
 * stateless HMAC-signed tokens. Role checks live in one middleware
 * (see server/middleware.ts), never scattered across routes.
 */
export type Role = 'admin' | 'reviewer' | 'member';

export interface AuthUser {
  id: number;
  email: string;
  displayName: string;
  role: Role;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${derived}:${salt}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [derived, salt] = stored.split(':');
  if (!derived || !salt) return false;
  const check = crypto.scryptSync(password, salt, 32).toString('hex');
  // constant-time compare
  const a = Buffer.from(derived, 'hex');
  const b = Buffer.from(check, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

interface TokenPayload {
  sub: number;
  role: Role;
  exp: number;
}

export function issueToken(user: AuthUser, ttlSeconds = 60 * 60 * 8): string {
  const payload: TokenPayload = {
    sub: user.id,
    role: user.role,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = sign(body);
  return `${body}.${sig}`;
}

export function verifyToken(token: string): TokenPayload | null {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = sign(body);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenPayload;
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

function sign(body: string): string {
  return crypto.createHmac('sha256', config.authSecret).update(body).digest('base64url');
}

export async function authenticate(email: string, password: string): Promise<AuthUser | null> {
  const { rows } = await pool.query<{
    id: number;
    email: string;
    display_name: string;
    role: Role;
    password_hash: string;
  }>('SELECT id, email, display_name, role, password_hash FROM users WHERE email = $1', [email]);
  const row = rows[0];
  if (!row) return null;
  if (!verifyPassword(password, row.password_hash)) return null;
  return { id: row.id, email: row.email, displayName: row.display_name, role: row.role };
}

export async function loadUser(id: number): Promise<AuthUser | null> {
  const { rows } = await pool.query<{
    id: number;
    email: string;
    display_name: string;
    role: Role;
  }>('SELECT id, email, display_name, role FROM users WHERE id = $1', [id]);
  const row = rows[0];
  if (!row) return null;
  return { id: row.id, email: row.email, displayName: row.display_name, role: row.role };
}
