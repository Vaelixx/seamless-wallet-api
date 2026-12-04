# Contributing to Seamless Wallet API

Contributions that improve ledger correctness, security hardening, performance, or developer experience are welcome.

## Opening Issues
- **Bugs:** Include reproduction steps, expected vs. actual HTTP response, and Node.js / PostgreSQL versions.
- **Security Vulnerabilities:** Do **not** open a public issue for exploitable vulnerabilities. Report security findings privately to the repository maintainers first.

## Pull Request Workflow
1. Fork the repository and create a feature branch from `main`.
2. Keep changes minimal, focused, and strictly typed (`strict: true`, zero `any`).
3. Never use floating-point numbers for monetary values — store and compute all amounts as `BigInt` minor units.
4. Add or update tests in `tests/wallet.test.ts` for any ledger, concurrency, validation, or security change.
5. Verify everything passes locally before opening a PR:
   ```bash
   npx prisma generate
   npm run typecheck
   npm test
   ```
