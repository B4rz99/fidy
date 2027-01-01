# Agent capability verification (GR-01)

Run `bash tools/formal/write-scope.sh` from the repository root with Bun, Node 24, installed dependencies and GNU timeout. The static gate runs the Node table via `--node-only`. Use the full command when changing the model or evaluating the verifier. It runs the Node table first.

Bun bundles the production `decideOperationAccess` decision for both Node and tla-ts. The model starts with an OAuth agent holding read permission and an operation requiring read. Each transition changes the caller kind, granted set or required capability and recomputes the decision.

The three requirements are read, write and dashboard in that order. Grant indices 0–2 represent the corresponding singletons. Indices 3–5 represent the pairs that omit dashboard, write and read respectively. Index 6 grants all three. The model encodes this table independently of the production decision. Node also checks set membership directly and pins the supported capability vocabulary.

A complete run exhausts 42 states across two caller kinds, seven nonempty sets and three requirements. A separate temporary model claims that a write-only PAT never receives permission to write. Only the named violation and checker exit 12 count as a successful control. A timeout, unsupported operation or unexpected state count requires investigation. Generated inputs and traces stay in a temporary directory and are removed on exit.

This finite check covers a single operation after the caller and grant have been resolved. It assumes one canonical ordering per set. Pairing, expiration, revocation, retries, owner isolation and transport behavior depend on the separate pure and adapter tests.
