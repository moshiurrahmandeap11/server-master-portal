import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import status from 'http-status';
import AppError from '../errorHelpers/AppError';
import { CookieUtils } from '../utils/cookie';
import { jwtUtils } from '../utils/jwt';
import { isTokenBlacklisted } from '../utils/tokenBlacklist';
import { env } from '../config/env';
import { prisma } from '../lib/prisma';
import { UserRole, UserStatus } from '../../generated/prisma';

const timingSafeMatch = (provided: string, expected?: string): boolean => {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
};

const isAdminScopeRequest = (req: Request): boolean => {
  const scopeQuery = String(req.query?.scope || '').toLowerCase();
  const scopeHeader = String(req.headers['x-portal-scope'] || '').toLowerCase();
  return scopeQuery === 'admin' || scopeHeader === 'admin';
};

const isUploadOrDownloadRoute = (req: Request): boolean => {
  const p = req.originalUrl || req.path || '';
  return /^\/(?:api\/)?(?:v1\/)?(?:uploads\/|download|applications\/[^/]+\/(?:messages|invoice))/.test(p);
};

const verifyTokenAndAccount = async (token: string) => {
  if (isTokenBlacklisted(token)) {
    throw new AppError(status.UNAUTHORIZED, 'সেশন লগআউট করা হয়েছে। অনুগ্রহ করে পুনরায় লগইন করুন।');
  }
  const verified = jwtUtils.verifyAccessToken(token);
  if (!verified.success || !verified.data) {
    throw new AppError(status.UNAUTHORIZED, 'সেশন মেয়াদোত্তীর্ণ অথবা অবৈধ টোকেন। পুনরায় লগইন করুন।');
  }
  const user = verified.data;
  if (user.candidateId !== 'ADMIN-SUPER' && !user.candidateId.startsWith('STAFF-')) {
    const account = await prisma.candidate.findUnique({
      where: { id: user.candidateId },
      select: { status: true, role: true },
    });
    if (!account || account.status !== UserStatus.ACTIVE) {
      throw new AppError(status.UNAUTHORIZED, 'আপনার অ্যাকাউন্টটি নিষ্ক্রিয় বা পাওয়া যায়নি।');
    }
  }
  return user;
};

export const checkAuth = (...requiredRoles: UserRole[]) => {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      // Optional machine-to-machine Admin Secret verification (no weak fallbacks)
      const adminSecret = (req.headers['x-admin-secret'] as string | undefined)?.trim();
      if (adminSecret && timingSafeMatch(adminSecret, env.ADMIN_SECRET_KEY)) {
        if (requiredRoles.length > 0 && !requiredRoles.includes(UserRole.ADMIN)) {
          throw new AppError(status.FORBIDDEN, 'আপনার এই রিসোর্সে প্রবেশের অনুমতি নেই।');
        }
        req.user = {
          candidateId: 'ADMIN-SUPER',
          email: 'admin@chakrisheba.com',
          role: UserRole.ADMIN,
          name: 'Super Admin',
        };
        return next();
      }

      const staffOnly =
        requiredRoles.length > 0 &&
        requiredRoles.every((r) => r === UserRole.ADMIN || r === UserRole.OPERATOR);
      const adminScope = isAdminScopeRequest(req);

      let accessToken: string | undefined;
      if (adminScope) {
        accessToken = CookieUtils.getAdminAccessToken(req);
      } else if (staffOnly) {
        accessToken =
          CookieUtils.getCookie(req, 'cs_admin_access_token') ||
          req.headers.authorization?.split(' ')[1] ||
          CookieUtils.getCookie(req, 'accessToken') ||
          CookieUtils.getCookie(req, 'cs_access_token');
      } else {
        accessToken = CookieUtils.getCandidateAccessToken(req);
        if (!accessToken && isUploadOrDownloadRoute(req)) {
          accessToken = CookieUtils.getCookie(req, 'cs_admin_access_token');
        }
      }

      if (!accessToken) {
        throw new AppError(status.UNAUTHORIZED, 'অননুমোদিত প্রবেশ! অনুগ্রহ করে লগইন করুন।');
      }

      const user = await verifyTokenAndAccount(accessToken);

      // Attach isolated adminUser if a valid cs_admin_access_token is also present on upload/download routes
      const adminCookie = CookieUtils.getCookie(req, 'cs_admin_access_token');
      if (adminCookie && adminCookie !== accessToken && isUploadOrDownloadRoute(req)) {
        try {
          const adminUser = await verifyTokenAndAccount(adminCookie);
          if (adminUser.role === UserRole.ADMIN || adminUser.role === UserRole.OPERATOR) {
            (req as any).adminUser = adminUser;
          }
        } catch {
          // Ignore invalid secondary admin token
        }
      }

      // Role check if specific roles are specified
      if (requiredRoles.length > 0 && !requiredRoles.includes(user.role)) {
        throw new AppError(status.FORBIDDEN, 'আপনার এই রিসোর্সে প্রবেশের অনুমতি নেই।');
      }

      req.user = user;
      next();
    } catch (error) {
      next(error);
    }
  };
};

export const optionalAuth = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const accessToken = isAdminScopeRequest(req)
      ? CookieUtils.getAdminAccessToken(req)
      : CookieUtils.getCandidateAccessToken(req);

    if (accessToken && !isTokenBlacklisted(accessToken)) {
      const verified = jwtUtils.verifyAccessToken(accessToken);
      if (verified.success && verified.data) {
        req.user = verified.data;
      }
    }
  } catch {
    // Ignore invalid optional tokens
  }
  next();
};
