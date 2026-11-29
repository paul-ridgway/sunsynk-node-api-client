# Sunsynk/PowerView AP Client

An API Client for Sunsynk/PowerView using https://pv.inteless.com

Demo/example usage: [sundial-cli](https://github.com/paul-ridgway/sundial-cli)

## Publishing to npm

Releases use GitHub Actions trusted publishing (OIDC). If `npm publish` fails with **E404**, see [docs/npm-trusted-publishing.md](docs/npm-trusted-publishing.md).

## Testing

```
npm test                # run the unit tests (vitest, HTTP mocked with nock; no network or credentials needed)
npm run test:coverage   # same, with a coverage report
npm run typecheck:test  # type-check the tests
npm run dev             # live smoke test against a real account (needs credentials.json)
```

Some tests pin current behaviour that is arguably a bug; those carry a comment saying so.

# TODO
- TODOs in the codebase
- Documentation
- Other time commands
- Inverter settings commands (System Mode etc)

