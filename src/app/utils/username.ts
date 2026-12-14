import status from 'http-status';
import { prisma } from '../lib/prisma';
import AppError from '../errorHelpers/AppError';

const RESERVED_USERNAMES = new Set([
  'admin',
  'administrator',
  'root',
  'support',
  'system',
  'chakrisheba',
  'chakri_sheba',
  'moderator',
  'staff',
  'api',
  'dashboard',
  'login',
  'register',
]);

export function normalizeUsername(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();
}

export function buildAutoUsername(emailPrefix: string, isGoogle = false): string {
  const cleanPrefix =
    String(emailPrefix || '')
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 16) || 'user';
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `${isGoogle ? 'usr_ggl' : 'usr'}_${cleanPrefix}_${rand}`;
}

export function validateUsernameFormat(username: string): { valid: boolean; reason?: string } {
  if (!username || username.length < 3) {
    return { valid: false, reason: 'ইউজারনেম কমপক্ষে ৩ অক্ষরের হতে হবে।' };
  }
  if (username.length > 30) {
    return { valid: false, reason: 'ইউজারনেম সর্বোচ্চ ৩০ অক্ষরের হতে পারবে।' };
  }
  if (!/^[a-z0-9][a-z0-9._]*[a-z0-9]$/.test(username) || username.includes('..')) {
    return {
      valid: false,
      reason: 'শুধুমাত্র ইংরেজি ছোট হাতের অক্ষর (a-z), সংখ্যা (0-9), ডট (.) ও আন্ডারস্কোর (_) ব্যবহার করা যাবে।',
    };
  }
  if (RESERVED_USERNAMES.has(username)) {
    return { valid: false, reason: 'এই ইউজারনেমটি সংরক্ষিত, অন্য একটি চেষ্টা করুন।' };
  }
  return { valid: true };
}

export async function checkUsernameAvailability(
  rawUsername: unknown,
  excludeCandidateId?: string,
): Promise<{
  available: boolean;
  valid: boolean;
  isCurrent: boolean;
  username: string;
  message: string;
}> {
  const clean = normalizeUsername(rawUsername);
  const fmt = validateUsernameFormat(clean);
  if (!fmt.valid) {
    return {
      available: false,
      valid: false,
      isCurrent: false,
      username: clean,
      message: fmt.reason || 'অবৈধ ইউজারনেম।',
    };
  }

  if (excludeCandidateId) {
    const current = await prisma.candidate.findUnique({
      where: { id: excludeCandidateId },
      select: { username: true },
    });
    if (current && current.username?.toLowerCase() === clean) {
      return {
        available: true,
        valid: true,
        isCurrent: true,
        username: clean,
        message: 'এটি আপনার বর্তমান ইউজারনেম।',
      };
    }
  }

  const conflict = await prisma.candidate.findFirst({
    where: {
      username: clean,
      ...(excludeCandidateId ? { id: { not: excludeCandidateId } } : {}),
    },
    select: { id: true },
  });

  if (conflict) {
    return {
      available: false,
      valid: true,
      isCurrent: false,
      username: clean,
      message: 'এই ইউজারনেমটি ইতিমধ্যে ব্যবহৃত হয়েছে, অন্য একটি চেষ্টা করুন।',
    };
  }

  return {
    available: true,
    valid: true,
    isCurrent: false,
    username: clean,
    message: 'ইউজারনেমটি ব্যবহারযোগ্য!',
  };
}

export async function assertAndNormalizeUsernameUpdate(
  rawUsername: unknown,
  candidateId: string,
): Promise<string> {
  const result = await checkUsernameAvailability(rawUsername, candidateId);
  if (!result.valid) {
    throw new AppError(status.BAD_REQUEST, result.message);
  }
  if (!result.available) {
    throw new AppError(status.CONFLICT, result.message);
  }
  return result.username;
}
