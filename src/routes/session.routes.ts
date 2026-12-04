import { Router } from 'express';
import { asyncHandler, sendSuccess } from '../errors';
import { createSession } from '../services/wallet.service';
import { createSessionSchema } from '../validation';

export const sessionRouter = Router();

sessionRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const { user_id, app_id, currency } = createSessionSchema.parse(req.body);
    const result = await createSession(user_id, app_id, currency);
    sendSuccess(res, result, 201);
  }),
);
