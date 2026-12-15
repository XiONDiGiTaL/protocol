# Contributing

Thanks for considering a contribution to PRØTOCOL.

## Development

Requirements: Node.js 20 or newer, npm, git. Semgrep is optional for local tests.

```bash
npm ci
npm run check     # typecheck, build dist/action.cjs, run tests
```

`npm test` compiles tests with `tsconfig.test.json` and runs `node --test`. Tests use local HTTP fake servers rather than module mocks; add end-to-end coverage with the existing helpers in `test/helpers/` where practical.

## Guidelines

- Keep the project GitHub-native and infrastructure-free: no hosted backend, database, telemetry, or mandatory paid service.
- Do not add dependencies unless they are clearly necessary; the runtime dependency list is intentionally small (`yaml`).
- Preserve the security model: least privilege, no PR-code execution, base-branch config, secret redaction, strict output validation, no automatic merges or commits.
- Issue classification must remain restricted to `issues.opened`; never add backfill, reclassification, or label removal.
- Deterministic checks must keep working without AI.
- Update documentation and `CHANGELOG.md` for behavior or configuration changes.
- Add tests for changed logic.
- Keep commits focused and use the repository's identity conventions. Do not add AI co-author trailers or automated assistant signatures.
- Preserve third-party attribution and licenses where they exist.

## Reporting bugs and vulnerabilities

- Bugs and feature requests: open a GitHub issue. New issues are classified automatically by PRØTOCOL when the workflow is active; you can still add labels manually.
- Security vulnerabilities: report privately as described in [SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your contributions are licensed under Apache-2.0, the license of this repository.
