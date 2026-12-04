## Summary
Briefly describe what this PR changes and why.

## Checklist
- [ ] All monetary amounts use `BigInt` minor units (never floats)
- [ ] Balance mutations use `prisma.$transaction` with `SELECT ... FOR UPDATE`
- [ ] `npm run typecheck` passes with zero errors (`strict: true`)
- [ ] `npm test` and `npm run simulate` pass
- [ ] Documentation (`README.md` / `docs/USER_GUIDE.md` / OpenAPI) updated if API changed
