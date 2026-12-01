import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../config/db';

interface AuthRequest extends Request {
  user?: { id: string };
  token?: string;
}

const parseCookies = (rc: string | undefined): Record<string, string> => {
  const list: Record<string, string> = {};
  if (!rc) return list;
  rc.split(';').forEach((cookie) => {
    const parts = cookie.split('=');
    list[parts.shift()!.trim()] = decodeURI(parts.join('='));
  });
  return list;
};

const sessionCache = new Map<string, { userId: string; expiresAt: number }>();

export const primeSessionCache = (token: string, userId: string, expiresAtMs: number) => {
  if (sessionCache.size > 5000) {
    const now = Date.now();
    for (const [k, v] of sessionCache.entries()) {
      if (v.expiresAt <= now) sessionCache.delete(k);
    }
  }
  sessionCache.set(token, { userId, expiresAt: expiresAtMs });
};

export const invalidateSessionCache = (token: string) => {
  sessionCache.delete(token);
};

export const invalidateUserSessionCache = (userId: string, exceptToken?: string) => {
  for (const [k, v] of sessionCache.entries()) {
    if (v.userId === userId && k !== exceptToken) {
      sessionCache.delete(k);
    }
  }
};

export const authenticateToken = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const authHeader = req.headers['authorization'];
    let token = authHeader && authHeader.split(' ')[1];

    if (!token && req.headers.cookie) {
      const cookies = parseCookies(req.headers.cookie);
      token = cookies['token'];
    }

    if (!token) {
      res.status(401).json({ message: 'Authentication required' });
      return;
    }

    // Verify token
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'fallback_secret') as { id: string };

    const cached = sessionCache.get(token);
    if (cached && cached.expiresAt > Date.now()) {
      req.user = { id: cached.userId };
      req.token = token;
      next();
      return;
    }

    // Check session in database
    const session = await prisma.session.findUnique({
      where: { token }
    });

    if (!session || session.expiresAt < new Date()) {
      if (session) {
        await prisma.session.delete({ where: { token } }).catch(() => {});
      }
      sessionCache.delete(token);
      res.status(401).json({ message: 'Session expired or revoked' });
      return;
    }

    sessionCache.set(token, { userId: decoded.id, expiresAt: session.expiresAt.getTime() });

    req.user = { id: decoded.id };
    req.token = token;
    next();
  } catch (err) {
    res.status(401).json({ message: 'Invalid or expired session' });
  }
};

