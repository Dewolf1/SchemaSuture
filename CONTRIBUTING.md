# Contributing to SchemaSuture

Thank you for your interest in contributing to SchemaSuture!

## Development Setup

```bash
npm ci
npm run check
npm run demo
```

Requires Node.js >= 20. Fork the repository first, clone your fork, then run the commands above.

## Architecture Principles

1. **Local-first and safe:** Never fetch remote `$ref`s, follow external URLs, execute consumer code, or follow symlinks outside `--consumer`.
2. **Deterministic output:** All maps/keys/results are sorted canonically and omit wall-clock timestamps.
3. **Honest uncertainty:** Flag unsupported OpenAPI constructs (`oneOf`, `anyOf`, `not`, webhooks, callbacks, non-JSON media types) and ambiguous changes as `potential` or `unsupported` instead of silently calling them safe.
4. **Small dependency set:** Keep runtime dependencies minimal (`typescript` and `yaml`).
5. **Independent modules:** Keep parsing, normalization, diffing, scanning, matching, reporting, and CLI decoupled.

## Finding a Contribution

Browse the [good first issues](https://github.com/Dewolf1/SchemaSuture/labels/good%20first%20issue) or [enhancements](https://github.com/Dewolf1/SchemaSuture/labels/enhancement). Comment on an issue with your proposed approach before starting a larger change.

Keep fixtures synthetic and self-contained. Never commit credentials, private API specifications, generated output or proprietary consumer code. Test both supported behavior and cases that must remain unresolved or require manual review.

## Pull Request Process

1. Fork and create a feature branch.
2. Add focused unit/integration tests under `tests/`.
3. Ensure `npm run check` passes cleanly.
4. Open a pull request using the repository template.
