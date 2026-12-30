# SeriesConfirmation

RS-03 and RS-05 check repeated evaluation of one retained identity with two versions of its evidence. An event means a confirmation record, including suppressed announcements. The witness changes live evidence while retaining the first suppressed snapshot.

RS-01, RS-02, RS-04 and RS-06 are partial. Ownership, comparability and matching are inputs, and the model infers no service status. It covers creation of the event in evaluation.ts, not downstream digest delivery, concurrent matching of multiple series or provider deduplication.

Run `bash tools/formal/check.sh` with optional `TLC_JAR` for a second checker. The first negative control weakens a guard. The Witness check must fail to demonstrate reachability. These checks exhaust the finite abstraction only. They do not execute TypeScript or prove provider behavior.
