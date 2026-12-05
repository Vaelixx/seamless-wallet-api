import { app, setShuttingDown } from './app';
import { config } from './config/env';
import { prisma } from './db';
import { logger } from './logger';
import { expireOverdueHolds } from './services/wallet.service';

const SHUTDOWN_TIMEOUT_MS = 10_000;
let isShuttingDown = false;
let isHoldSweepRunning = false;
let holdCleanupInterval: NodeJS.Timeout | undefined;

const server = app.listen(config.PORT, () => {
  logger.info(
    {
      port: config.PORT,
      env: config.NODE_ENV,
      holdCleanupEnabled: config.ENABLE_HOLD_CLEANUP,
    },
    'seamless_wallet_server_started',
  );

  const isPrimaryWorker =
    process.env.NODE_APP_INSTANCE === undefined || process.env.NODE_APP_INSTANCE === '0';

  if (config.ENABLE_HOLD_CLEANUP && isPrimaryWorker) {
    holdCleanupInterval = setInterval(() => {
      if (isHoldSweepRunning || isShuttingDown) {
        return;
      }
      isHoldSweepRunning = true;
      expireOverdueHolds()
        .then(({ expiredCount, releasedAmountTotal }) => {
          if (expiredCount > 0) {
            logger.info(
              { expiredCount, releasedAmountTotal: releasedAmountTotal.toString() },
              'auto_expired_overdue_holds',
            );
          }
        })
        .catch((err: unknown) => {
          const errorName = err instanceof Error ? err.name : 'UnknownError';
          logger.error({ errorName }, 'hold_cleanup_sweep_error');
        })
        .finally(() => {
          isHoldSweepRunning = false;
        });
    }, config.HOLD_CLEANUP_INTERVAL_MS);
    holdCleanupInterval.unref();
  }
});

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  setShuttingDown(true);
  logger.info({ signal }, 'graceful_shutdown_initiated');

  if (holdCleanupInterval) {
    clearInterval(holdCleanupInterval);
  }

  const forceExitTimer = setTimeout(() => {
    logger.error('graceful_shutdown_timed_out_forcing_exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExitTimer.unref();

  server.closeIdleConnections();

  server.close(async (closeErr) => {
    if (closeErr) {
      logger.error({ errorName: closeErr.name }, 'http_server_close_error');
    }
    try {
      await prisma.$disconnect();
      logger.info('prisma_disconnected_cleanly');
      process.exit(closeErr ? 1 : 0);
    } catch (disconnectErr) {
      const errorName = disconnectErr instanceof Error ? disconnectErr.name : 'UnknownError';
      logger.error({ errorName }, 'prisma_disconnect_error');
      process.exit(1);
    }
  });
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  const errorName = reason instanceof Error ? reason.name : 'UnhandledRejection';
  logger.error({ errorName }, 'unhandled_promise_rejection');
});
