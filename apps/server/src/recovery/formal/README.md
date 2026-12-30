# RecoveryCode

RC-01–05 cover two revisions of one owner's credential. Use represents the atomic write of one support Case with consumption. Reserve starts a rotation. Revoke abstracts loss of freshness, expiry or revocation between the Directory reservation and the owner write. Rotate must recheck authority. The witness spends both successive codes once.

The model assumes a successful atomic Case write and omits retention, cryptographic material, provider decisions and session creation. See local-support.ts and local-rotation.ts. The Cloudflare adapter checks rollback on failure, a stale revision and revocation during reservation.

Run `bash tools/formal/check.sh` with optional `TLC_JAR` for a second checker. The first negative control weakens a guard. The Witness check must fail to demonstrate reachability. These checks exhaust the finite abstraction only. They do not execute TypeScript or prove provider behavior.
