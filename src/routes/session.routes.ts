import { Router } from 'express';
import { AppError, asyncHandler, sendSuccess } from '../errors';
import { verifyHmac } from '../middleware/verifyHmac';
import { verifySession } from '../middleware/verifySession';
import { createSession, revokeSession } from '../services/wallet.service';
import { createSessionSchema } from '../validation';

export const sessionRouter = Router();

sessionRouter.use(verifyHmac);

sessionRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const appClient = req.appClient;
    if (!appClient) {
      throw new AppError(401, 'MISSING_APP_CONTEXT', 'Authenticated app context not initialized');
    }
    const { user_id, app_id, currency } = createSessionSchema.parse(req.body);
    if (appClient.id !== app_id) {
      throw new AppError(403, 'APP_ID_MISMATCH', 'Authenticated X-App-Id does not match body app_id');
    }
    const result = await createSession(user_id, app_id, currency);
    sendSuccess(res, result, 201);
  }),
);

sessionRouter.post(
  '/revoke',
  verifySession,
  asyncHandler(async (req, res) => {
    const session = req.sessionAuth;
    if (!session) {
      throw new AppError(401, 'MISSING_SESSION_CONTEXT', 'Session context not initialized');
    }
    const result = await revokeSession(session.sessionId, session.appId);
    sendSuccess(res, result);
  }),
);
