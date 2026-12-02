import { NextFunction, Request, Response } from 'express';

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

function getClientIp(req: Request): string {
  const fwd = (req.headers['x-forwarded-for'] as string) || '';
  return (fwd.split(',')[0] || req.ip || req.socket?.remoteAddress || 'unknown').trim();
}

/**
 * Sliding-window rate limiter for authentication & admin PIN endpoints.
 * Admin PIN/login attempts are strictly capped at 5 attempts per 15 minutes per IP.
 */
export function authRateLimiter(req: Request, res: Response, next: NextFunction) {
  const now = Date.now();
  const ip = getClientIp(req);
  const isAdminAttempt = Boolean(
    req.body?.adminPin ||
      req.body?.role === 'admin' ||
      String(req.body?.loginId || '').toLowerCase() === 'admin',
  );

  const maxAttempts = isAdminAttempt ? 5 : 20;
  const windowMs = 15 * 60 * 1000;
  const key = `${isAdminAttempt ? 'admin' : 'user'}:${ip}`;

  // Opportunistic cleanup
  if (buckets.size > 2000) {
    for (const [k, b] of buckets.entries()) {
      if (b.resetAt <= now) buckets.delete(k);
    }
  }

  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs };
    buckets.set(key, bucket);
  }

  if (bucket.count >= maxAttempts) {
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader('Retry-After', String(retryAfterSec));
    return res.status(429).json({
      success: false,
      error: isAdminAttempt
        ? 'অতিরিক্ত ভুল অ্যাডমিন পিন চেষ্টার কারণে ১৫ মিনিটের জন্য ব্লক করা হয়েছে।'
        : 'অতিরিক্ত লগইন চেষ্টার কারণে কিছুক্ষণ পর আবার চেষ্টা করুন।',
    });
  }

  // Only count failed attempts (4xx) or increment on response finish if >= 400
  res.on('finish', () => {
    if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 400) {
      const b = buckets.get(key);
      if (b) b.count += 1;
    } else if (res.statusCode >= 200 && res.statusCode < 300) {
      buckets.delete(key);
    }
  });

  next();
}
