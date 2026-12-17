# Usage-limit corpus

`tests/usage-limit-corpus.test.ts` runs every file here through the harness classifiers
(`AgentHarness.classifyLimit`, or the shared detector for a harness without one).

A change to limit detection (`detect-usage-limit.ts`, `usage-limit-at-exit.ts`,
`classify-limit.ts`, `task-events/`, or a harness's `classifyLimit`) needs a fixture:
the output that was missed, or the output that was wrongly taken for a limit.

- `<harness>/<case>.json`: a finished run of that harness and the expected result.
  With `"events": true`, `stdout` is the CLI's JSONL event output and is decoded first,
  as in a task run.
- `false-detections/<case>.json`: text an agent printed that was once, or could be,
  taken for a limit. It must not be a limit for any harness, on stdout or stderr.

`provenance` says how much a fixture proves:

| Value      | Meaning                                                             |
| ---------- | ------------------------------------------------------------------- |
| `captured` | Output of the real CLI, run against a local mock API                |
| `reported` | Message from a real run or incident, recorded when support was added |
| `assumed`  | Constructed. Replace it with a captured one when you have it        |

Redact before committing: no account names, emails, tokens, paths, session ids or
private code. Never exhaust an account to capture a limit; point the CLI at a local
server that answers 429 instead.
