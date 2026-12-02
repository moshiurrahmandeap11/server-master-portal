import crypto from 'crypto';

// In-memory JWT revocation list (auto-pruned by token expiration)
const revokedTokens = new Map<string, number>();

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function blacklistToken(token?: string | null, ttlMs = 7 * 24 * 60 * 60 * 1000): void {
  if (!token) return;
  const now = Date.now();
  // Opportunistic cleanup of expired entries
  if (revokedTokens.size > 500) {
    for (const [k, exp] of revokedTokens.entries()) {
      if (exp <= now) revokedTokens.delete(k);
    }
  }
  revokedTokens.set(hashToken(token), now + ttlMs);
}

export function isTokenBlacklisted(token?: string | null): boolean {
  if (!token) return false;
  const key = hashToken(token);
  const exp = revokedTokens.get(key);
  if (!exp) return false;
  if (exp <= Date.now()) {
    revokedTokens.delete(key);
    return false;
  }
  return true;
}
