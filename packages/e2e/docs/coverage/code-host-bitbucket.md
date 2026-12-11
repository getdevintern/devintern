# Bitbucket code host e2e coverage

Scope: Bitbucket Cloud as the code host.

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### Bitbucket Cloud: implement, push, PR, invalid API credentials

- Surface: External dependency: source control
- Status: `live`
- Evidence: `tests/code/bitbucket.test.ts`
- Missing: Worker/lifecycle/review/CI/conflict coverage against the real service. Push, the PR request, missing token, API rejection, and a worker-run PR are covered offline in the row below.
- Last reviewed: 2026-12-08

### Bitbucket Cloud (offline): push, PR request contract, missing token, API rejection

- Surface: External dependency: source control
- Status: `default`
- Evidence: `tests/local/bitbucket-offline-delivery.test.ts`, `providers/fake-bitbucket.ts`
- Missing: Tracker lifecycle, review, CI, and conflict flows; worker coverage of the two failure cases; SSH remotes; the real service's acceptance of the request (live row above).
  - Observed (unconfirmed intent): a one-shot run exits 0 when the PR cannot be created (missing token or API rejection). The failure shows in the output and the `failed` run record.
  - Observed (unconfirmed intent): the client sends `Authorization: Bearer`, while `docs/code/configuration.md` tells users to create an app password, which Bitbucket normally accepts only as Basic auth. Not verified against the real service.
  - Observed (unconfirmed intent): a comment on `PRManager.findOpenChangeRequest` says Bitbucket adopts an existing PR on a duplicate create, but the client only reports the rejection.
- Last reviewed: 2026-12-08

## Test notes

### `tests/local/bitbucket-offline-delivery.test.ts`

Runs the built CLI with `origin` set to `https://bitbucket.org/e2e-ws/fixture.git`, mapped to a local bare repository. `helpers/bitbucket-api-redirect-preload.cjs` sends `api.bitbucket.org` to a loopback fake, and a recording proxy refuses all other HTTP(S).

| Case          | What it proves                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| One-shot run  | Branch pushed; one PR request with the bearer token, source, destination, `close_source_branch: false`; the PR URL is printed and recorded |
| Missing token | Branch still pushed, no API request, "Bitbucket client not configured", run `failed`, exit 0                                               |
| API 400       | Bitbucket's `error.message` is reported, one attempt, branch kept, run `failed`, exit 0                                                    |
| Worker task   | `worker add` through the daemon opens the PR and records its URL                                                                           |

The cases that set a token also check that it (plain or URL-encoded) is in no output or file of the fixture.

- Run: `bun run --filter @getdevintern/code build`, then `bun test tests/local/bitbucket-offline-delivery.test.ts` from `packages/e2e`.
- Prerequisites: Git and the built CLI. No Bitbucket account or network.
