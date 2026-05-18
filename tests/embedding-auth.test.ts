import { describe, it, expect } from 'vitest';
import { embed, cosineSimilarity, EMBED_DIM } from '../src/lib/embedding.js';
import { hashPassword, verifyPassword, issueToken, verifyToken } from '../src/lib/auth.js';

describe('embedding', () => {
  it('produces a fixed-dimension unit vector', () => {
    const v = embed('warm minimalist scandinavian sofa');
    expect(v).toHaveLength(EMBED_DIM);
    const mag = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    expect(mag).toBeCloseTo(1, 5);
  });

  it('is deterministic', () => {
    expect(embed('oak table')).toEqual(embed('oak table'));
  });

  it('ranks similar descriptors closer than dissimilar ones', () => {
    const a = embed('warm minimalist scandinavian boucle sofa');
    const b = embed('warm minimalist scandinavian linen sofa');
    const c = embed('industrial concrete brutalist table');
    expect(cosineSimilarity(a, b)).toBeGreaterThan(cosineSimilarity(a, c));
  });
});

describe('auth', () => {
  it('hashes and verifies passwords', () => {
    const h = hashPassword('secret123');
    expect(verifyPassword('secret123', h)).toBe(true);
    expect(verifyPassword('wrong', h)).toBe(false);
  });

  it('issues and verifies tokens', () => {
    const token = issueToken({ id: 7, email: 'a@b.c', displayName: 'A', role: 'reviewer' });
    const payload = verifyToken(token);
    expect(payload?.sub).toBe(7);
    expect(payload?.role).toBe('reviewer');
  });

  it('rejects a tampered token', () => {
    const token = issueToken({ id: 7, email: 'a@b.c', displayName: 'A', role: 'member' });
    const tampered = token.slice(0, -4) + 'AAAA';
    expect(verifyToken(tampered)).toBeNull();
  });

  it('rejects an expired token', () => {
    const token = issueToken({ id: 7, email: 'a@b.c', displayName: 'A', role: 'admin' }, -10);
    expect(verifyToken(token)).toBeNull();
  });
});
