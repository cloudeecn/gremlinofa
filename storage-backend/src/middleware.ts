/**
 * Express middleware for authentication and CORS
 */

import type { Request, Response, NextFunction } from 'express';
import { config } from './config.js';

// Extend Express Request to include userId
declare module 'express-serve-static-core' {
  interface Request {
    userId?: string;
  }
}

/**
 * Basic Auth middleware
 * Extracts userId from the username part of Basic Auth credentials
 * Password is currently ignored (placeholder for future control plane auth)
 */
export function basicAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Basic ')) {
    res.status(401).json({ error: 'Authorization required' });
    return;
  }

  try {
    const base64Credentials = authHeader.slice(6); // Remove 'Basic '
    const credentials = Buffer.from(base64Credentials, 'base64').toString('utf-8');
    const [userId] = credentials.split(':');

    if (!userId) {
      res.status(401).json({ error: 'Invalid credentials format' });
      return;
    }

    // Attach userId to request
    req.userId = userId;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid authorization header' });
  }
}

/** Preflights are per URL; without this every record URL costs two requests. */
const PREFLIGHT_MAX_AGE_SECONDS = '7200';

/**
 * CORS middleware
 * Supports multiple origins via comma-separated CORS_ORIGIN env var
 */
export function cors(req: Request, res: Response, next: NextFunction): void {
  const origins = config.corsOrigins;

  if (!origins) {
    // Same-domain only - no CORS headers
    next();
    return;
  }

  if (origins === '*') {
    // Allow all origins
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Max-Age', PREFLIGHT_MAX_AGE_SECONDS);

    // Handle preflight
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
  } else {
    // Multiple origins - check incoming Origin header
    const requestOrigin = req.headers.origin;

    if (requestOrigin && origins.includes(requestOrigin)) {
      // Echo back the matching origin
      res.setHeader('Access-Control-Allow-Origin', requestOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Max-Age', PREFLIGHT_MAX_AGE_SECONDS);

      // Handle preflight
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
  }

  next();
}
