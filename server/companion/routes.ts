import express, { type Request, type Response } from 'express';
import {
  CompanionAuthController,
  getClientIp,
  isHttpsRequest,
  type CompanionAdminRequest,
} from './auth.ts';
import { CompanionActionError, CompanionRelayService } from './relay.ts';
import { CompanionStorageUnavailableError } from './store.ts';
import {
  ALLOWED_COMPANION_CAPABILITIES,
  COMPANION_PROTOCOL_VERSION,
  COMPANION_WS_PATH,
  type CompanionStore,
} from './types.ts';

export interface CompanionAdminRouterOptions {
  auth: CompanionAuthController;
  relay: CompanionRelayService;
  store: CompanionStore;
}

function handleRouteError(res: Response, err: unknown): void {
  if (err instanceof CompanionActionError) {
    res.status(err.statusCode).json({ error: err.message, code: err.code });
    return;
  }
  if (err instanceof CompanionStorageUnavailableError) {
    res.status(503).json({ error: err.message, code: err.code });
    return;
  }
  res.status(500).json({
    error: 'Unexpected Companion management error.',
    code: 'INTERNAL_ERROR',
  });
}

export function createCompanionAdminRouter(
  options: CompanionAdminRouterOptions,
): express.Router {
  const { auth, relay, store } = options;
  const router = express.Router();

  // Strictly prevent browser/proxy caching of administrative Companion endpoints
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  // --------------------------------------------------------------------------
  // Authentication Status & Session Lifecycle
  // --------------------------------------------------------------------------

  router.get('/auth/session', async (req: Request, res: Response) => {
    const storageHealth = await store.healthCheck();
    let claims = null;
    try {
      claims = await auth.extractValidSession(req);
    } catch (err) {
      const message =
        err instanceof CompanionStorageUnavailableError
          ? err.message
          : 'Persistent session revocation storage is unavailable.';
      res.status(503).json({
        error: message,
        code: 'STORAGE_UNAVAILABLE',
        configured: auth.config.configured,
        missingConfig: auth.config.missingVars,
        authenticated: false,
        ownerId: null,
        csrfToken: null,
        protocolVersion: COMPANION_PROTOCOL_VERSION,
        wsPath: COMPANION_WS_PATH,
        allowedCapabilities: [...ALLOWED_COMPANION_CAPABILITIES],
        storage: {
          mode: store.backendMode,
          isProductionReady: store.isProductionReady,
          healthy: false,
          message: storageHealth.error ?? message,
        },
      });
      return;
    }

    res.json({
      configured: auth.config.configured,
      missingConfig: auth.config.missingVars,
      authenticated: Boolean(claims),
      ownerId: claims?.ownerId ?? null,
      csrfToken: claims ? auth.getCsrfTokenForSession(claims) : null,
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      wsPath: COMPANION_WS_PATH,
      allowedCapabilities: [...ALLOWED_COMPANION_CAPABILITIES],
      storage: {
        mode: store.backendMode,
        isProductionReady: store.isProductionReady,
        healthy: storageHealth.ok,
        message: storageHealth.error ?? null,
      },
    });
  });

  router.post('/auth/login', async (req: Request, res: Response) => {
    if (!auth.config.configured) {
      res.status(503).json({
        error:
          'Companion admin authentication is not configured. Set EVO_COMPANION_ADMIN_PASSWORD and EVO_COMPANION_SESSION_SECRET (min 32 chars).',
        code: 'CONFIGURATION_REQUIRED',
        missingConfig: auth.config.missingVars,
      });
      return;
    }

    if (auth.config.isProduction && !isHttpsRequest(req)) {
      res.status(403).json({
        error: 'HTTPS is required to sign in to Companion administration in production.',
        code: 'HTTPS_REQUIRED',
      });
      return;
    }

    try {
      const clientIp = getClientIp(req);
      const rate = await auth.loginLimiter.consume(clientIp);
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(Math.ceil(rate.retryAfterMs / 1000)));
        res.status(429).json({
          error: 'Too many failed login attempts. Please wait before trying again.',
          code: 'RATE_LIMITED',
          retryAfterMs: rate.retryAfterMs,
        });
        return;
      }

      const password =
        typeof req.body?.password === 'string' ? req.body.password : '';
      if (!password || !auth.verifyPasswordAttempt(password)) {
        if (rate.remaining === 0) {
          res.setHeader('Retry-After', String(Math.ceil(rate.retryAfterMs / 1000)));
          res.status(429).json({
            error: 'Too many failed login attempts. Please wait before trying again.',
            code: 'RATE_LIMITED',
            retryAfterMs: rate.retryAfterMs,
          });
          return;
        }
        res.status(401).json({
          error: 'Invalid owner password.',
          code: 'INVALID_PASSWORD',
        });
        return;
      }

      await auth.loginLimiter.reset(clientIp);
      const { claims, csrfToken } = auth.issueSession(req, res);
      res.json({
        authenticated: true,
        ownerId: claims.ownerId,
        csrfToken,
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post(
    '/auth/logout',
    auth.requireAdmin,
    async (req: CompanionAdminRequest, res: Response) => {
      try {
        if (!req.companionSession) {
          res.status(401).json({
            error: 'Owner authentication required.',
            code: 'UNAUTHORIZED',
          });
          return;
        }
        // Persist durable revocation BEFORE clearing cookie or reporting success
        await auth.revokeSession(req.companionSession);
        res.setHeader('Set-Cookie', auth.buildClearCookieHeader(req));
        res.json({ authenticated: false, revoked: true });
      } catch (err) {
        handleRouteError(res, err);
      }
    },
  );

  // --------------------------------------------------------------------------
  // Protected Local Companion Pairing & Device Management Routes
  // --------------------------------------------------------------------------

  router.get('/status', auth.requireAdmin, async (req: CompanionAdminRequest, res: Response) => {
    try {
      const ownerId = req.companionSession!.ownerId;
      const [storageHealth, snapshot] = await Promise.all([
        store.healthCheck(),
        relay.getOwnerSnapshot(ownerId),
      ]);

      res.json({
        protocolVersion: COMPANION_PROTOCOL_VERSION,
        wsPath: COMPANION_WS_PATH,
        allowedCapabilities: [...ALLOWED_COMPANION_CAPABILITIES],
        storage: {
          mode: store.backendMode,
          isProductionReady: store.isProductionReady,
          healthy: storageHealth.ok,
          message: storageHealth.error ?? null,
        },
        activePairingCodes: snapshot.activePairingCodes,
        pendingRequests: snapshot.pendingRequests,
        devices: snapshot.devices,
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post(
    '/pairing-codes',
    auth.requireAdmin,
    async (req: CompanionAdminRequest, res: Response) => {
      try {
        const ownerId = req.companionSession!.ownerId;
        const issued = await relay.generatePairingCode(ownerId);
        res.status(201).json(issued);
      } catch (err) {
        handleRouteError(res, err);
      }
    },
  );

  router.post(
    '/requests/:requestId/approve',
    auth.requireAdmin,
    async (req: CompanionAdminRequest, res: Response) => {
      try {
        const ownerId = req.companionSession!.ownerId;
        const requestId = String(req.params.requestId || '').trim();
        if (!requestId) {
          res.status(400).json({ error: 'requestId is required.', code: 'INVALID_REQUEST' });
          return;
        }
        const device = await relay.approvePairingRequest(ownerId, requestId);
        res.json({ device });
      } catch (err) {
        handleRouteError(res, err);
      }
    },
  );

  router.post(
    '/requests/:requestId/reject',
    auth.requireAdmin,
    async (req: CompanionAdminRequest, res: Response) => {
      try {
        const ownerId = req.companionSession!.ownerId;
        const requestId = String(req.params.requestId || '').trim();
        if (!requestId) {
          res.status(400).json({ error: 'requestId is required.', code: 'INVALID_REQUEST' });
          return;
        }
        const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
        const result = await relay.rejectPairingRequest(ownerId, requestId, reason);
        res.json(result);
      } catch (err) {
        handleRouteError(res, err);
      }
    },
  );

  router.post(
    '/devices/:deviceId/revoke',
    auth.requireAdmin,
    async (req: CompanionAdminRequest, res: Response) => {
      try {
        const ownerId = req.companionSession!.ownerId;
        const deviceId = String(req.params.deviceId || '').trim();
        if (!deviceId) {
          res.status(400).json({ error: 'deviceId is required.', code: 'INVALID_REQUEST' });
          return;
        }
        const device = await relay.revokeDevice(ownerId, deviceId);
        res.json({ device });
      } catch (err) {
        handleRouteError(res, err);
      }
    },
  );

  return router;
}
