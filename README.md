# Sunsynk/PowerView AP Client

An API Client for Sunsynk/PowerView using https://pv.inteless.com

Demo/example usage: [sundial-cli](https://github.com/paul-ridgway/sundial-cli)

## Publishing to npm

Releases use GitHub Actions trusted publishing (OIDC). If `npm publish` fails with **E404**, see [docs/npm-trusted-publishing.md](docs/npm-trusted-publishing.md).

## Errors

- `AuthenticationError` — logging in or refreshing the token failed. `code` is the API's error code (or the HTTP status), `status` the HTTP status when there was one.
- `ApiError` — a data request was answered with `success: false`. `message` and `code` come from the API.
- Anything else (network failures, non-401 HTTP errors) is the underlying axios error.

Both classes, `Client`, `DefaultRefreshTokenProvider` and the response types are exported from the package root.

Methods that take a `Date` send its UTC calendar day.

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

