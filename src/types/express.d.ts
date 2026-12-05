import type { App } from '@prisma/client';
import type { Logger } from 'pino';

export type AppScope =
  | 'wallet:read'
  | 'wallet:debit'
  | 'wallet:credit'
  | 'wallet:rollback'
  | 'wallet:hold'
  | 'wallet:batch'
  | 'wallet:transfer'
  | '*';

export type AuthenticatedApp = Pick<App, 'id' | 'name' | 'isActive' | 'isSandbox' | 'scopes'>;

export interface SessionAuthContext {
  sessionId: string;
  userId: string;
  walletId: string;
  appId: string;
  currency: string;
  isSandbox: boolean;
}

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      log: Logger;
      rawBody?: Buffer;
      appClient?: AuthenticatedApp;
      sessionAuth?: SessionAuthContext;
    }
  }
}
