/**
 * PM2 Production Cluster Configuration
 * Install log rotation once on host: `npx pm2 install pm2-logrotate && npx pm2 set pm2-logrotate:max_size 50M`
 * Start:  `npx pm2 start ecosystem.config.cjs`
 * Reload: `npx pm2 reload ecosystem.config.cjs --update-env`
 */
module.exports = {
  apps: [
    {
      name: 'seamless-wallet-api',
      script: './dist/src/server.js',
      instances: 'max',
      exec_mode: 'cluster',
      max_memory_restart: '512M',
      kill_timeout: 10000,
      listen_timeout: 8000,
      autorestart: true,
      merge_logs: true,
      out_file: './logs/wallet-out.log',
      error_file: './logs/wallet-error.log',
      env: {
        NODE_ENV: 'production',
        TRUST_PROXY: '1',
      },
    },
  ],
};
