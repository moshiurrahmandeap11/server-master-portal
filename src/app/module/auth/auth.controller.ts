import { Request, Response } from 'express';
import status from 'http-status';
import { catchAsync } from '../../shared/catchAsync';
import { authService } from './auth.service';
import { CookieUtils } from '../../utils/cookie';
import { jwtUtils } from '../../utils/jwt';
import { checkUsernameAvailability } from '../../utils/username';
import { blacklistToken } from '../../utils/tokenBlacklist';
import { UserRole } from '../../../generated/prisma';

const isAdminPortalRequest = (req: Request): boolean => {
  const qScope = String(req.query?.scope || '').toLowerCase();
  const bScope = String(req.body?.scope || req.body?.portal || '').toLowerCase();
  const hScope = String(req.headers['x-portal-scope'] || '').toLowerCase();
  const roleHint = String(req.body?.role || '').toLowerCase();
  const loginId = String(req.body?.loginId || '').toLowerCase();
  return (
    qScope === 'admin' ||
    bScope === 'admin' ||
    hScope === 'admin' ||
    roleHint === 'admin' ||
    Boolean(req.body?.adminPin) ||
    loginId === 'admin'
  );
};

export const authController = {
  signUp: catchAsync(async (req: Request, res: Response) => {
    const result = await authService.signUp(req.body);

    res.status(status.CREATED).json({
      statusCode: status.CREATED,
      success: true,
      message: 'রেজিস্ট্রেশন সফল হয়েছে! আপনার ইমেইল ঠিকানায় ৬-সংখ্যার ওটিপি কোড পাঠানো হয়েছে।',
      requiresVerification: result.requiresVerification,
      email: result.email,
      devOtp: result.devOtp,
      candidateId: result.candidateId,
      data: result,
    });
  }),

  login: catchAsync(async (req: Request, res: Response) => {
    const rememberMe = req.body?.rememberMe !== false;
    const isAdminScope = isAdminPortalRequest(req);
    const result = await authService.login(req.body);

    const isStaffUser =
      result.user?.role === UserRole.ADMIN || result.user?.role === UserRole.OPERATOR;

    if (isAdminScope) {
      if (!isStaffUser) {
        return res.status(status.FORBIDDEN).json({
          statusCode: status.FORBIDDEN,
          success: false,
          message: 'শুধুমাত্র অ্যাডমিন বা অপারেটর অ্যাকাউন্ট দিয়ে এখানে লগইন করা যাবে।',
        });
      }
      if (result.accessToken && result.refreshToken) {
        CookieUtils.setAdminAuthCookies(res, result.accessToken, result.refreshToken, rememberMe);
      }
    } else if (result.accessToken && result.refreshToken) {
      CookieUtils.setAuthCookies(res, result.accessToken, result.refreshToken, rememberMe);
    }

    const roleName = (result.user.role || 'CANDIDATE').toLowerCase();

    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      isLoggedIn: true,
      message: 'লগইন সফল হয়েছে!',
      role: roleName,
      user: result.user,
      data: result,
    });
  }),

  verifyEmail: catchAsync(async (req: Request, res: Response) => {
    const result = await authService.verifyEmailOtp(req.body);

    if (result.accessToken && result.refreshToken) {
      CookieUtils.setAuthCookies(res, result.accessToken, result.refreshToken);
    }

    const roleName = (result.user.role || 'CANDIDATE').toLowerCase();

    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      isLoggedIn: true,
      message: 'ইমেইল সফলভাবে ভেরিফাই হয়েছে!',
      role: roleName,
      user: result.user,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      data: result,
    });
  }),

  resendOtp: catchAsync(async (req: Request, res: Response) => {
    const email = req.body.email || req.body.identifier;
    const result = await authService.resendOtp(email);

    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      message: 'নতুন ওটিপি কোড পাঠানো হয়েছে।',
      devOtp: result.devOtp,
      data: result,
    });
  }),

  refreshToken: catchAsync(async (req: Request, res: Response) => {
    const isAdminScope = isAdminPortalRequest(req);
    const token = isAdminScope
      ? CookieUtils.getCookie(req, 'cs_admin_refresh_token') || req.body?.refreshToken
      : CookieUtils.getCookie(req, 'refreshToken') ||
        CookieUtils.getCookie(req, 'cs_refresh_token') ||
        req.body?.refreshToken;
    if (!token) {
      return res.status(status.UNAUTHORIZED).json({
        statusCode: status.UNAUTHORIZED,
        success: false,
        isLoggedIn: false,
        message: 'রিফ্রেশ টোকেন পাওয়া যায়নি।',
      });
    }

    const result = await authService.refreshToken(token);
    if (isAdminScope) {
      if (result.user?.role !== UserRole.ADMIN && result.user?.role !== UserRole.OPERATOR) {
        return res.status(status.FORBIDDEN).json({
          statusCode: status.FORBIDDEN,
          success: false,
          message: 'অ্যাডমিন সেশন অনুমোদিত নয়।',
        });
      }
      CookieUtils.setAdminAuthCookies(res, result.accessToken, result.refreshToken);
    } else {
      CookieUtils.setAuthCookies(res, result.accessToken, result.refreshToken);
    }

    const roleName = (result.user.role || 'CANDIDATE').toLowerCase();

    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      isLoggedIn: true,
      message: 'টোকেন নবায়ন সফল হয়েছে!',
      role: roleName,
      user: result.user,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      data: result,
    });
  }),

  logout: catchAsync(async (req: Request, res: Response) => {
    const isAdminScope = isAdminPortalRequest(req);
    const refreshToken = isAdminScope
      ? CookieUtils.getCookie(req, 'cs_admin_refresh_token') || req.body?.refreshToken
      : CookieUtils.getCookie(req, 'refreshToken') ||
        CookieUtils.getCookie(req, 'cs_refresh_token') ||
        req.body?.refreshToken;
    const accessToken = isAdminScope
      ? CookieUtils.getCookie(req, 'cs_admin_access_token') || req.headers.authorization?.split(' ')[1]
      : CookieUtils.getCookie(req, 'accessToken') ||
        CookieUtils.getCookie(req, 'cs_access_token') ||
        req.headers.authorization?.split(' ')[1];
    blacklistToken(accessToken);
    await authService.logout(refreshToken);
    if (isAdminScope) {
      CookieUtils.clearAdminAuthCookies(res);
    } else {
      CookieUtils.clearAuthCookies(res);
    }

    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      isLoggedIn: false,
      role: null,
      user: null,
      message: 'সফলভাবে লগআউট করা হয়েছে।',
      data: null,
    });
  }),

  getMe: catchAsync(async (req: Request, res: Response) => {
    const result = await authService.getMe(req.user!.candidateId);
    const roleName = (result.role || 'CANDIDATE').toLowerCase();
    const rawImp = CookieUtils.getCookie(req, 'cs_impersonating');
    let impersonatingName: string | null = null;
    if (rawImp) {
      try {
        impersonatingName = decodeURIComponent(rawImp);
      } catch {
        impersonatingName = rawImp;
      }
    } else if ((req.user as any)?.isImpersonating) {
      impersonatingName = result.name || 'Candidate';
    }

    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      isLoggedIn: true,
      role: roleName,
      isImpersonating: Boolean(impersonatingName),
      impersonatingName,
      user: result,
      message: 'প্রোফাইল লোড সফল হয়েছে।',
      data: result,
    });
  }),

  googleSignIn: catchAsync(async (req: Request, res: Response) => {
    const result = await authService.googleSignIn(req.body.credential);

    if (result.accessToken && result.refreshToken) {
      CookieUtils.setAuthCookies(res, result.accessToken, result.refreshToken);
    }

    const roleName = (result.user.role || 'CANDIDATE').toLowerCase();

    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      isLoggedIn: true,
      role: roleName,
      user: result.user,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      redirectUrl: '/dashboard',
      message: 'গুগল সাইন-ইন সফল হয়েছে!',
      data: result,
    });
  }),

  changePassword: catchAsync(async (req: Request, res: Response) => {
    const result = await authService.changePassword(req.user!.candidateId, req.body);
    CookieUtils.setAuthCookies(res, result.accessToken, result.refreshToken);

    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      message: 'পাসওয়ার্ড সফলভাবে পরিবর্তন করা হয়েছে!',
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      data: result,
    });
  }),

  forgotPassword: catchAsync(async (req: Request, res: Response) => {
    const result = await authService.forgotPassword(req.body);
    if ((result as any).accessToken && (result as any).refreshToken) {
      CookieUtils.setAuthCookies(res, (result as any).accessToken, (result as any).refreshToken);
    }

    res.status(status.OK).json({
      statusCode: status.OK,
      success: true,
      message: (result as any).message || 'পাসওয়ার্ড রিসেট অনুরোধ সফল হয়েছে।',
      ...(typeof result === 'object' ? result : {}),
      data: result,
    });
  }),

  checkUsernameAvailability: catchAsync(async (req: Request, res: Response) => {
    const rawUsername = String(req.query?.username || '');
    let excludeId = typeof req.query?.excludeId === 'string' ? req.query.excludeId.trim() : '';

    if (!excludeId) {
      const token =
        req.cookies?.accessToken ||
        (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : '');
      if (token) {
        try {
          const decoded = jwtUtils.verifyAccessToken(token);
          if (decoded?.success && decoded.data?.candidateId) {
            excludeId = decoded.data.candidateId;
          }
        } catch {
          // Ignore invalid/expired token for public availability check
        }
      }
    }

    const result = await checkUsernameAvailability(rawUsername, excludeId || undefined);
    return res.status(status.OK).json({
      success: true,
      ...result,
    });
  }),
};
