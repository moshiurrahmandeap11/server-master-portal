import crypto from 'crypto';
import status from 'http-status';
import { prisma } from '../../lib/prisma';
import AppError from '../../errorHelpers/AppError';
import { bcryptUtils } from '../../utils/bcrypt';
import { jwtUtils } from '../../utils/jwt';
import { emailUtils } from '../../utils/email';
import { env } from '../../config/env';
import { toProtectedPrivateUrl } from '../../utils/r2Storage';
import { computeProfileCompleteness } from '../../utils/eligibility';
import { buildAutoUsername, normalizeUsername } from '../../utils/username';
import { resolveDivisionForDistrict } from '../../utils/bdLocation';
import { ISignUpPayload, ILoginPayload, IVerifyOtpPayload, IAuthResponse } from './auth.interface';
import { OtpType, UserRole, UserStatus } from '../../../generated/prisma';

const timingSafeMatch = (provided: string, expected?: string): boolean => {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
};

const generateOtp = (): string => crypto.randomInt(100000, 1000000).toString();

const MAX_OTP_ATTEMPTS = 5;

const verifyActiveOtp = async (email: string, providedOtp: string, type: OtpType, markUsed: boolean) => {
  const latestOtp = await prisma.verificationOtp.findFirst({
    where: {
      email,
      type,
      isUsed: false,
      expiresAt: { gt: new Date() },
    },
    orderBy: { createdAt: 'desc' },
  });

  if (!latestOtp) {
    throw new AppError(status.BAD_REQUEST, 'ভুল বা মেয়াদোত্তীর্ণ ওটিপি কোড। পুনরায় ওটিপি পাঠান।');
  }

  if (latestOtp.attempts >= MAX_OTP_ATTEMPTS) {
    await prisma.verificationOtp.update({ where: { id: latestOtp.id }, data: { isUsed: true } });
    throw new AppError(status.TOO_MANY_REQUESTS, 'অতিরিক্ত ভুল ওটিপি চেষ্টার কারণে কোডটি বাতিল হয়েছে। অনুগ্রহ করে নতুন ওটিপি পাঠান।');
  }

  if (latestOtp.otp !== providedOtp.trim()) {
    const nextAttempts = latestOtp.attempts + 1;
    await prisma.verificationOtp.update({
      where: { id: latestOtp.id },
      data: {
        attempts: nextAttempts,
        ...(nextAttempts >= MAX_OTP_ATTEMPTS ? { isUsed: true } : {}),
      },
    });
    throw new AppError(status.BAD_REQUEST, 'ভুল বা মেয়াদোত্তীর্ণ ওটিপি কোড।');
  }

  if (markUsed) {
    await prisma.verificationOtp.update({
      where: { id: latestOtp.id },
      data: { isUsed: true },
    });
  }

  return latestOtp;
};

// In-memory grace period map for rotated tokens (60s buffer to absorb concurrent pipeline/middleware requests)
const rotatedTokensGraceMap = new Map<string, {
  accessToken: string;
  refreshToken: string;
  user: any;
  expiresAt: number;
}>();

function cleanupGraceMap() {
  const now = Date.now();
  for (const [key, val] of rotatedTokensGraceMap.entries()) {
    if (val.expiresAt < now) {
      rotatedTokensGraceMap.delete(key);
    }
  }
}

export const authService = {
  signUp: async (payload: ISignUpPayload) => {
    const cleanEmail = payload.email.trim().toLowerCase();
    const existing = await prisma.candidate.findUnique({ where: { email: cleanEmail } });
    if (existing) {
      throw new AppError(status.CONFLICT, 'এই ইমেইল দিয়ে ইতিমধ্যে একটি অ্যাকাউন্ট রয়েছে। সরাসরি লগইন করুন।');
    }

    const rawPhone = payload.phone?.trim();
    const cleanPhone = rawPhone
      ? rawPhone
          .replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)))
          .replace(/[\s\-+]/g, '')
          .replace(/^88/, '')
      : null;
    if (cleanPhone) {
      const phoneExists = await prisma.candidate.findFirst({
        where: { phone: cleanPhone },
        select: { id: true },
      });
      if (phoneExists) {
        throw new AppError(status.CONFLICT, 'এই মোবাইল নম্বর দিয়ে ইতিমধ্যে একটি অ্যাকাউন্ট রয়েছে।');
      }
    }

    const rawNid = (payload as any).nid ? String((payload as any).nid).trim() : null;
    if (rawNid) {
      const nidExists = await prisma.candidate.findFirst({
        where: { nid: rawNid },
        select: { id: true },
      });
      if (nidExists) {
        throw new AppError(status.CONFLICT, 'এই এনআইডি (NID) নম্বর দিয়ে ইতিমধ্যে একটি অ্যাকাউন্ট রয়েছে।');
      }
    }

    const passwordHash = await bcryptUtils.hashPassword(payload.password);
    const cleanUsername = payload.username?.trim()
      ? normalizeUsername(payload.username)
      : buildAutoUsername(cleanEmail.split('@')[0], false);

    const candidate = await prisma.candidate.create({
      data: {
        email: cleanEmail,
        name: payload.name.trim(),
        nameBn: payload.nameBn?.trim(),
        phone: cleanPhone,
        ...(rawNid ? { nid: rawNid } : {}),
        username: cleanUsername,
        passwordHash,
        district: payload.district || 'ঢাকা',
        division: resolveDivisionForDistrict(payload.district || 'ঢাকা', payload.division),
        role: UserRole.CANDIDATE,
        isEmailVerified: false,
      },
    });

    // Generate 6-digit OTP
    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    await prisma.verificationOtp.create({
      data: {
        email: cleanEmail,
        otp,
        type: OtpType.VERIFY_EMAIL,
        candidateId: candidate.id,
        expiresAt,
      },
    });

    const emailRes = await emailUtils.sendOtpEmail(cleanEmail, otp, 'verify');

    return {
      candidateId: candidate.id,
      email: cleanEmail,
      requiresVerification: true,
      devOtp: emailRes.devOtp,
    };
  },

  login: async (payload: ILoginPayload): Promise<IAuthResponse> => {
    const rememberMe = payload.rememberMe !== false;
    const refreshExpiryMs = rememberMe ? 30 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
    const refreshJwtExp = rememberMe ? '30d' : '24h';

    // 1. ADMIN LOGIN (via role === 'admin', adminPin, or loginId === 'admin')
    const isAdminRequest = payload.role === 'admin' || Boolean(payload.adminPin) || payload.loginId?.toLowerCase() === 'admin';
    if (isAdminRequest) {
      const pin = (payload.adminPin || payload.password || '').trim();
      if (!pin || !timingSafeMatch(pin, env.ADMIN_SECRET_KEY)) {
        throw new AppError(status.UNAUTHORIZED, 'ভুল অ্যাডমিন সিক্রেট পিন বা পাসওয়ার্ড!');
      }

      // Upsert admin record in DB for session integrity
      const adminCandidate = await prisma.candidate.upsert({
        where: { id: 'ADMIN-SUPER' },
        update: {
          role: UserRole.ADMIN,
          status: UserStatus.ACTIVE,
        },
        create: {
          id: 'ADMIN-SUPER',
          email: 'admin@chakrisheba.com',
          username: 'admin',
          name: 'Super Admin',
          nameBn: 'সুপার অ্যাডমিন',
          passwordHash: 'ADMIN_KEY_MANAGED',
          role: UserRole.ADMIN,
          isEmailVerified: true,
          district: 'ঢাকা',
          division: 'ঢাকা',
        },
      });

      const tokenPayload = {
        candidateId: adminCandidate.id,
        email: adminCandidate.email,
        role: UserRole.ADMIN,
        name: adminCandidate.name,
      };

      const accessToken = jwtUtils.createAccessToken(tokenPayload);
      const refreshToken = jwtUtils.createRefreshToken({ candidateId: adminCandidate.id }, refreshJwtExp);

      await prisma.session.create({
        data: {
          candidateId: adminCandidate.id,
          refreshToken,
          expiresAt: new Date(Date.now() + refreshExpiryMs),
        },
      });

      return {
        user: {
          id: adminCandidate.id,
          email: adminCandidate.email,
          name: adminCandidate.name,
          role: UserRole.ADMIN,
          phone: adminCandidate.phone,
          username: adminCandidate.username,
          isEmailVerified: true,
          walletBalance: Number(adminCandidate.walletBalance),
          district: adminCandidate.district,
          division: adminCandidate.division,
        },
        accessToken,
        refreshToken,
      };
    }

    // 2. CANDIDATE LOGIN (accepts loginId, email, identifier, or phone)
    const id = (payload.loginId || payload.email || payload.identifier || payload.phone || '').trim().toLowerCase();
    if (!id || !payload.password) {
      throw new AppError(status.BAD_REQUEST, 'ইমেইল/ইউজারনেম এবং পাসওয়ার্ড প্রদান করুন।');
    }

    const candidate = await prisma.candidate.findFirst({
      where: {
        OR: [
          { email: id },
          { username: id },
          { phone: id },
        ],
      },
    });

    if (!candidate) {
      throw new AppError(status.UNAUTHORIZED, 'ভুল ইউজারনেম/ইমেইল অথবা পাসওয়ার্ড।');
    }

    if (candidate.status !== UserStatus.ACTIVE) {
      throw new AppError(status.FORBIDDEN, 'আপনার অ্যাকাউন্টটি বর্তমানে নিষ্ক্রিয় বা স্থগিত রয়েছে। সাপোর্টে যোগাযোগ করুন।');
    }

    const isValid = await bcryptUtils.comparePassword(payload.password, candidate.passwordHash);
    if (!isValid) {
      throw new AppError(status.UNAUTHORIZED, 'ভুল ইউজারনেম/ইমেইল অথবা পাসওয়ার্ড।');
    }

    if (!candidate.isEmailVerified) {
      const otp = generateOtp();
      await prisma.verificationOtp.create({
        data: {
          email: candidate.email,
          otp,
          type: OtpType.VERIFY_EMAIL,
          candidateId: candidate.id,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        },
      });
      const emailRes = await emailUtils.sendOtpEmail(candidate.email, otp, 'verify');
      throw new AppError(
        status.FORBIDDEN,
        'আপনার ইমেইল ভেরিফাই করা হয়নি। ইমেইলে পাঠানো ওটিপি কোড দিয়ে ভেরিফাই করুন।',
        '',
        { requiresVerification: true, email: candidate.email, ...(emailRes.devOtp ? { devOtp: emailRes.devOtp } : {}) }
      );
    }

    const tokenPayload = {
      candidateId: candidate.id,
      email: candidate.email,
      role: candidate.role,
      phone: candidate.phone,
      name: candidate.name,
    };

    const accessToken = jwtUtils.createAccessToken(tokenPayload);
    const refreshToken = jwtUtils.createRefreshToken({ candidateId: candidate.id }, refreshJwtExp);

    // Save refresh session in DB
    await prisma.session.create({
      data: {
        candidateId: candidate.id,
        refreshToken,
        expiresAt: new Date(Date.now() + refreshExpiryMs),
      },
    });

    return {
      user: {
        id: candidate.id,
        email: candidate.email,
        name: candidate.name,
        role: candidate.role,
        phone: candidate.phone,
        username: candidate.username,
        isEmailVerified: candidate.isEmailVerified,
        walletBalance: Number(candidate.walletBalance),
        district: candidate.district,
        division: candidate.division,
      },
      accessToken,
      refreshToken,
    };
  },

  verifyEmailOtp: async (payload: IVerifyOtpPayload): Promise<IAuthResponse> => {
    const cleanEmail = payload.email.trim().toLowerCase();
    await verifyActiveOtp(cleanEmail, payload.otp, OtpType.VERIFY_EMAIL, true);

    const candidate = await prisma.candidate.update({
      where: { email: cleanEmail },
      data: { isEmailVerified: true },
    });

    const tokenPayload = {
      candidateId: candidate.id,
      email: candidate.email,
      role: candidate.role,
      phone: candidate.phone,
      name: candidate.name,
    };

    const accessToken = jwtUtils.createAccessToken(tokenPayload);
    const refreshToken = jwtUtils.createRefreshToken({ candidateId: candidate.id });

    // Save refresh session in DB
    await prisma.session.create({
      data: {
        candidateId: candidate.id,
        refreshToken,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    return {
      user: {
        id: candidate.id,
        email: candidate.email,
        name: candidate.name,
        role: candidate.role,
        phone: candidate.phone,
        username: candidate.username,
        isEmailVerified: true,
        walletBalance: Number(candidate.walletBalance),
        district: candidate.district,
        division: candidate.division,
      },
      accessToken,
      refreshToken,
    };
  },

  resendOtp: async (identifier: string) => {
    const cleanId = (identifier || '').trim().toLowerCase();
    const candidate = await prisma.candidate.findFirst({
      where: {
        OR: [{ email: cleanId }, { username: cleanId }, { phone: cleanId }],
      },
    });
    if (!candidate) {
      throw new AppError(status.NOT_FOUND, 'এই ইমেইলে কোনো অ্যাকাউন্ট পাওয়া যায়নি।');
    }

    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await prisma.verificationOtp.create({
      data: {
        email: candidate.email,
        otp,
        type: OtpType.VERIFY_EMAIL,
        candidateId: candidate.id,
        expiresAt,
      },
    });

    const emailRes = await emailUtils.sendOtpEmail(candidate.email, otp, 'verify');
    return { success: true, ...(emailRes.devOtp ? { devOtp: emailRes.devOtp } : {}) };
  },

  refreshToken: async (token: string) => {
    // 1. Check if this token was recently rotated within the 60s grace window
    cleanupGraceMap();
    const graceEntry = rotatedTokensGraceMap.get(token);
    if (graceEntry && graceEntry.expiresAt > Date.now()) {
      return {
        accessToken: graceEntry.accessToken,
        refreshToken: graceEntry.refreshToken,
        user: graceEntry.user,
      };
    }

    const verified = jwtUtils.verifyRefreshToken(token);
    if (!verified.success || !verified.data) {
      throw new AppError(status.UNAUTHORIZED, 'অবৈধ রিফ্রেশ টোকেন। পুনরায় লগইন করুন।');
    }

    const session = await prisma.session.findUnique({
      where: { refreshToken: token },
      include: { candidate: true },
    });

    if (!session || session.expiresAt < new Date()) {
      throw new AppError(status.UNAUTHORIZED, 'সেশন বাতিল করা হয়েছে। দয়া করে লগইন করুন।');
    }

    const candidate = session.candidate;
    if (candidate.status !== UserStatus.ACTIVE) {
      await prisma.session.delete({ where: { id: session.id } }).catch(() => {});
      throw new AppError(status.FORBIDDEN, 'আপনার অ্যাকাউন্টটি বর্তমানে নিষ্ক্রিয় বা স্থগিত রয়েছে। সাপোর্টে যোগাযোগ করুন।');
    }
    const tokenPayload = {
      candidateId: candidate.id,
      email: candidate.email,
      role: candidate.role,
      phone: candidate.phone,
      name: candidate.name,
    };

    const newAccessToken = jwtUtils.createAccessToken(tokenPayload);
    const newRefreshToken = jwtUtils.createRefreshToken({ candidateId: candidate.id });

    // Rotate refresh token
    await prisma.session.update({
      where: { id: session.id },
      data: {
        refreshToken: newRefreshToken,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    const result = {
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
      user: {
        id: candidate.id,
        email: candidate.email,
        name: candidate.name,
        role: candidate.role,
      },
    };

    // Keep in grace window for 60 seconds to absorb concurrent requests
    rotatedTokensGraceMap.set(token, {
      ...result,
      expiresAt: Date.now() + 60 * 1000,
    });

    return result;
  },

  getMe: async (candidateId: string) => {
    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
      include: {
        educations: true,
        documents: true,
        _count: {
          select: { applications: true, savedJobs: true },
        },
      },
    });

    if (!candidate) {
      throw new AppError(status.NOT_FOUND, 'প্রার্থী অ্যাকাউন্ট খুঁজে পাওয়া যায়নি।');
    }

    const { passwordHash: _, ...safeCandidate } = candidate;
    return {
      ...safeCandidate,
      profileCompleteness: computeProfileCompleteness(safeCandidate as any),
      photoUrl: toProtectedPrivateUrl(safeCandidate.photoUrl || safeCandidate.avatarUrl, 'candidate-documents') || safeCandidate.photoUrl,
      avatarUrl: toProtectedPrivateUrl(safeCandidate.avatarUrl || safeCandidate.photoUrl, 'candidate-documents') || safeCandidate.avatarUrl,
      signatureUrl: toProtectedPrivateUrl(safeCandidate.signatureUrl, 'candidate-documents') || safeCandidate.signatureUrl,
      nidFrontUrl: toProtectedPrivateUrl(safeCandidate.nidFrontUrl, 'candidate-documents') || safeCandidate.nidFrontUrl,
      nidBackUrl: toProtectedPrivateUrl(safeCandidate.nidBackUrl, 'candidate-documents') || safeCandidate.nidBackUrl,
      fatherNidUrl: toProtectedPrivateUrl(safeCandidate.fatherNidUrl, 'candidate-documents') || safeCandidate.fatherNidUrl,
      motherNidUrl: toProtectedPrivateUrl(safeCandidate.motherNidUrl, 'candidate-documents') || safeCandidate.motherNidUrl,
      nagorikCertificateUrl: toProtectedPrivateUrl(safeCandidate.nagorikCertificateUrl, 'candidate-documents') || safeCandidate.nagorikCertificateUrl,
      birthCertificateUrl: toProtectedPrivateUrl(safeCandidate.birthCertificateUrl, 'candidate-documents') || safeCandidate.birthCertificateUrl,
      characterCertificateUrl: toProtectedPrivateUrl(safeCandidate.characterCertificateUrl, 'candidate-documents') || safeCandidate.characterCertificateUrl,
      quotaCertificateUrl: toProtectedPrivateUrl(safeCandidate.quotaCertificateUrl, 'candidate-documents') || safeCandidate.quotaCertificateUrl,
      documents: (safeCandidate.documents || []).map((d: any) => ({
        ...d,
        fileUrl: toProtectedPrivateUrl(d.fileUrl, 'candidate-documents') || d.fileUrl,
      })),
    };
  },

  logout: async (refreshToken?: string) => {
    if (refreshToken) {
      await prisma.session.deleteMany({ where: { refreshToken } }).catch(() => {});
    }
    return { success: true };
  },

  googleSignIn: async (credential: string): Promise<IAuthResponse> => {
    if (!credential) {
      throw new AppError(status.BAD_REQUEST, 'গুগল ক্রেডেনশিয়াল টোকেন পাওয়া যায়নি।');
    }

    // 1. Verify token with Google's public tokeninfo endpoint
    let payload: any;
    try {
      const googleRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
      if (!googleRes.ok) {
        throw new Error('Token verification failed');
      }
      payload = await googleRes.json();
    } catch {
      throw new AppError(status.UNAUTHORIZED, 'গুগল সাইন-ইন টোকেন ভ্যালিডেশন ব্যর্থ হয়েছে।');
    }

    const { email, name, picture, sub, aud, email_verified } = payload;
    if (!email) {
      throw new AppError(status.BAD_REQUEST, 'গুগল অ্যাকাউন্ট থেকে কোনো ইমেইল পাওয়া যায়নি।');
    }
    if (email_verified !== true && email_verified !== 'true') {
      throw new AppError(status.UNAUTHORIZED, 'গুগল অ্যাকাউন্টের ইমেইল ভেরিফাইড নয়।');
    }

    const configuredClientId = env.GOOGLE_CLIENT_ID?.trim();
    if (configuredClientId && aud !== configuredClientId) {
      console.warn(`[Google OAuth Warning] Token audience mismatch: ${aud} vs ${configuredClientId}`);
      throw new AppError(status.UNAUTHORIZED, 'গুগল ক্লায়েন্ট আইডি অমিল (Client ID mismatch)।');
    }

    const cleanEmail = email.trim().toLowerCase();
    const displayName = (name || 'গুগল ইউজার').trim();

    let candidate = await prisma.candidate.findUnique({
      where: { email: cleanEmail },
    });

    if (!candidate) {
      const generatedUsername = buildAutoUsername(cleanEmail.split('@')[0], true);
      candidate = await prisma.candidate.create({
        data: {
          email: cleanEmail,
          name: displayName,
          nameBn: displayName,
          username: generatedUsername,
          passwordHash: '',
          avatarUrl: picture || null,
          googleId: sub,
          role: UserRole.CANDIDATE,
          isEmailVerified: true,
          district: 'ঢাকা',
          division: 'ঢাকা',
        },
      });
    } else {
      if (candidate.status !== UserStatus.ACTIVE) {
        throw new AppError(status.FORBIDDEN, 'আপনার অ্যাকাউন্টটি বর্তমানে নিষ্ক্রিয় বা স্থগিত রয়েছে। সাপোর্টে যোগাযোগ করুন।');
      }
      candidate = await prisma.candidate.update({
        where: { id: candidate.id },
        data: {
          isEmailVerified: true,
          googleId: candidate.googleId || sub,
          avatarUrl: candidate.avatarUrl || picture || null,
        },
      });
    }

    const tokenPayload = {
      candidateId: candidate.id,
      email: candidate.email,
      role: candidate.role,
      phone: candidate.phone,
      name: candidate.name,
    };

    const accessToken = jwtUtils.createAccessToken(tokenPayload);
    const refreshToken = jwtUtils.createRefreshToken({ candidateId: candidate.id });

    await prisma.session.create({
      data: {
        candidateId: candidate.id,
        refreshToken,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    return {
      user: {
        id: candidate.id,
        email: candidate.email,
        name: candidate.name,
        role: candidate.role,
        phone: candidate.phone,
        username: candidate.username,
        isEmailVerified: true,
        walletBalance: Number(candidate.walletBalance),
        district: candidate.district,
        division: candidate.division,
      },
      accessToken,
      refreshToken,
    };
  },

  changePassword: async (candidateId: string, payload: { oldPassword?: string; currentPassword?: string; newPassword: string }) => {
    const currentPass = payload.oldPassword || payload.currentPassword || '';
    const candidate = await prisma.candidate.findUnique({ where: { id: candidateId } });
    if (!candidate) {
      throw new AppError(status.NOT_FOUND, 'প্রার্থী অ্যাকাউন্ট খুঁজে পাওয়া যায়নি।');
    }

    if (candidate.passwordHash) {
      const isValid = await bcryptUtils.comparePassword(currentPass, candidate.passwordHash);
      if (!isValid) {
        throw new AppError(status.BAD_REQUEST, 'বর্তমান পাসওয়ার্ডটি সঠিক নয়।');
      }
    }

    const newHash = await bcryptUtils.hashPassword(payload.newPassword);
    await prisma.candidate.update({
      where: { id: candidateId },
      data: { passwordHash: newHash },
    });

    // Invalidate all existing refresh sessions on password change
    await prisma.session.deleteMany({ where: { candidateId: candidate.id } });

    const tokenPayload = {
      candidateId: candidate.id,
      email: candidate.email,
      role: candidate.role,
      phone: candidate.phone,
      name: candidate.name,
    };

    const accessToken = jwtUtils.createAccessToken(tokenPayload);
    const refreshToken = jwtUtils.createRefreshToken({ candidateId: candidate.id });

    // Save refresh session in DB
    await prisma.session.create({
      data: {
        candidateId: candidate.id,
        refreshToken,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    return { accessToken, refreshToken };
  },

  forgotPassword: async (payload: { action: string; identifier?: string; email?: string; otp?: string; newPassword?: string }) => {
    const cleanId = (payload.identifier || payload.email || '').trim().toLowerCase();
    if (!cleanId) {
      throw new AppError(status.BAD_REQUEST, 'ইমেইল অথবা মোবাইল নম্বর প্রদান করুন।');
    }

    const candidate = await prisma.candidate.findFirst({
      where: {
        OR: [
          { email: cleanId },
          { username: cleanId },
          { phone: cleanId },
        ],
      },
    });

    if (!candidate) {
      throw new AppError(status.NOT_FOUND, 'এই তথ্যে কোনো অ্যাকাউন্ট খুঁজে পাওয়া যায়নি।');
    }

    if (payload.action === 'request_otp' || payload.action === 'send_otp') {
      const otp = generateOtp();
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

      await prisma.verificationOtp.create({
        data: {
          email: candidate.email,
          otp,
          type: OtpType.RESET_PASSWORD,
          candidateId: candidate.id,
          expiresAt,
        },
      });

      const emailRes = await emailUtils.sendOtpEmail(candidate.email, otp, 'reset');
      return {
        success: true,
        maskedTarget: candidate.email.replace(/(.{2})(.*)(@.*)/, '$1***$3'),
        ...(emailRes.devOtp ? { devOtp: emailRes.devOtp } : {}),
      };
    }

    if (payload.action === 'verify_otp') {
      if (!payload.otp) {
        throw new AppError(status.BAD_REQUEST, 'ওটিপি কোড প্রদান করুন।');
      }

      await verifyActiveOtp(candidate.email, payload.otp, OtpType.RESET_PASSWORD, false);

      return { success: true, message: 'ওটিপি ভেরিফিকেশন সফল হয়েছে।' };
    }

    if (payload.action === 'reset_password') {
      if (!payload.otp || !payload.newPassword) {
        throw new AppError(status.BAD_REQUEST, 'ওটিপি কোড এবং নতুন পাসওয়ার্ড প্রদান করুন।');
      }

      await verifyActiveOtp(candidate.email, payload.otp, OtpType.RESET_PASSWORD, true);

      const newHash = await bcryptUtils.hashPassword(payload.newPassword);
      await prisma.candidate.update({
        where: { id: candidate.id },
        data: { passwordHash: newHash },
      });

      // Invalidate all existing refresh sessions on password reset
      await prisma.session.deleteMany({ where: { candidateId: candidate.id } });

      const tokenPayload = {
        candidateId: candidate.id,
        email: candidate.email,
        role: candidate.role,
        phone: candidate.phone,
        name: candidate.name,
      };

      const accessToken = jwtUtils.createAccessToken(tokenPayload);
      const refreshToken = jwtUtils.createRefreshToken({ candidateId: candidate.id });

      // Save refresh session in DB
      await prisma.session.create({
        data: {
          candidateId: candidate.id,
          refreshToken,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        },
      });

      return {
        success: true,
        message: 'পাসওয়ার্ড সফলভাবে পরিবর্তন করা হয়েছে।',
        accessToken,
        refreshToken,
        user: {
          id: candidate.id,
          email: candidate.email,
          name: candidate.name,
          role: candidate.role,
        },
      };
    }

    throw new AppError(status.BAD_REQUEST, 'অবৈধ অ্যাকশন অনুরোধ।');
  },
};
