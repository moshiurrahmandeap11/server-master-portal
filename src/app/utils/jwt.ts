import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { env } from '../config/env';
import { IRequestUser } from '../interfaces/requestUser.interface';

export const jwtUtils = {
  createAccessToken: (payload: IRequestUser): string => {
    const exp = payload.role === 'ADMIN' ? '6h' : '2h';
    return jwt.sign(payload, env.ACCESS_TOKEN_SECRET, { expiresIn: exp });
  },

  createRefreshToken: (payload: { candidateId: string }, expiresIn: '24h' | '30d' | '7d' = '7d'): string => {
    return jwt.sign(
      { ...payload, jti: crypto.randomUUID() },
      env.REFRESH_TOKEN_SECRET,
      { expiresIn }
    );
  },

  verifyAccessToken: (token: string): { success: boolean; data?: IRequestUser; error?: string } => {
    try {
      const decoded = jwt.verify(token, env.ACCESS_TOKEN_SECRET) as IRequestUser;
      return { success: true, data: decoded };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  },

  verifyRefreshToken: (token: string): { success: boolean; data?: { candidateId: string }; error?: string } => {
    try {
      const decoded = jwt.verify(token, env.REFRESH_TOKEN_SECRET) as { candidateId: string };
      return { success: true, data: decoded };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  },
};
