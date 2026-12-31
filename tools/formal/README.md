# Write scope verification

Run `bash tools/formal/write-scope.sh` from the repository root with Bun, Node 24, installed dependencies and GNU timeout. The static gate runs only the exhaustive Node table via `--node-only`. Use the full command when changing the model or evaluating the verifier. It runs the Node table first.

Bun resolves the server aliases and bundles the same production access decision for Node and tla-ts. The input space consists of PAT and OAuth agent callers with exactly one capability, read or write. The policy always requires write. The check starts with a read-only OAuth caller, computes the initial decision and lets either input change. Both actions recompute the decision. The invariant only reads the result.

A complete run must exhaust four distinct states. A separate temporary model adds a deliberately false claim that a PAT with write is never granted access. Only the named violation and checker exit 12 count as a successful control. A timeout, unsupported operation or unexpected state count requires investigation. Generated inputs and traces stay in a temporary directory and are removed on exit.

The table and model cover the same four decisions. They do not cover compound scopes, denial reasons, credentials, revocation, UserStore routing or isolation between Users. Keep the broader policy tests and authenticated adapter journeys for those properties.
