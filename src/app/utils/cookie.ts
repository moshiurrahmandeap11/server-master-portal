import { Request, Response } from 'express';
import { env } from '../config/env';

const buildCookieOptions = () => {
  const isSecure = env.COOKIE_SECURE;
  const cookieDomain = env.COOKIE_DOMAIN;

  return {
    httpOnly: true,
    secure: isSecure,
    sameSite: (isSecure ? 'none' : 'lax') as 'none' | 'lax',
    path: '/',
    ...(cookieDomain ? { domain: cookieDomain } : {}),
  };
};

export const CookieUtils = {
  setAuthCookies: (
    res: Response,
    accessToken: string,
    refreshToken: string,
    rememberMe = true
  ) => {
    const cookieOptions = buildCookieOptions();
    const refreshMaxAge = rememberMe ? 30 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;

    res.cookie('accessToken', accessToken, {
      ...cookieOptions,
      maxAge: 15 * 60 * 1000, // 15 mins
    });

    res.cookie('cs_access_token', accessToken, {
      ...cookieOptions,
      maxAge: 15 * 60 * 1000,
    });

    res.cookie('refreshToken', refreshToken, {
      ...cookieOptions,
      maxAge: refreshMaxAge,
    });

    res.cookie('cs_refresh_token', refreshToken, {
      ...cookieOptions,
      maxAge: refreshMaxAge,
    });
  },

  setAdminAuthCookies: (
    res: Response,
    accessToken: string,
    refreshToken: string,
    rememberMe = true
  ) => {
    const cookieOptions = buildCookieOptions();
    const refreshMaxAge = rememberMe ? 30 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;

    res.cookie('cs_admin_access_token', accessToken, {
      ...cookieOptions,
      maxAge: 15 * 60 * 1000, // 15 mins
    });

    res.cookie('cs_admin_refresh_token', refreshToken, {
      ...cookieOptions,
      maxAge: refreshMaxAge,
    });
  },

  clearAuthCookies: (res: Response) => {
    const { domain, ...hostOnlyOptions } = buildCookieOptions() as {
      httpOnly: boolean;
      secure: boolean;
      sameSite: 'none' | 'lax';
      path: string;
      domain?: string;
    };
    const domainOptions = domain ? { ...hostOnlyOptions, domain } : undefined;

    for (const name of ['accessToken', 'cs_access_token', 'refreshToken', 'cs_refresh_token']) {
      res.clearCookie(name, hostOnlyOptions);
      if (domainOptions) {
        res.clearCookie(name, domainOptions);
      }
    }
  },

  clearAdminAuthCookies: (res: Response) => {
    const { domain, ...hostOnlyOptions } = buildCookieOptions() as {
      httpOnly: boolean;
      secure: boolean;
      sameSite: 'none' | 'lax';
      path: string;
      domain?: string;
    };
    const domainOptions = domain ? { ...hostOnlyOptions, domain } : undefined;

    for (const name of ['cs_admin_access_token', 'cs_admin_refresh_token']) {
      res.clearCookie(name, hostOnlyOptions);
      if (domainOptions) {
        res.clearCookie(name, domainOptions);
      }
    }
  },

  getCookie: (req: Request, name: string): string | undefined => {
    return req.cookies?.[name];
  },

  getCandidateAccessToken: (req: Request): string | undefined => {
    return (
      req.cookies?.['accessToken'] ||
      req.cookies?.['cs_access_token'] ||
      req.headers.authorization?.split(' ')[1]
    );
  },

  getAdminAccessToken: (req: Request): string | undefined => {
    return (
      req.cookies?.['cs_admin_access_token'] ||
      req.headers.authorization?.split(' ')[1]
    );
  },
};
