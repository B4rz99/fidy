# Occurrence

RP-01, RP-02 and RP-04 use the original local date as key. Two intended days clamp to the same day in short months. A move changes the display only. Transaction 1 belongs to the owner and 2 is foreign. Removing 1 invalidates current links. Close snapshots a decision independently of current eligibility.

RP-03, RP-05–07 are partial. The model has one plan, one month, one link, no payment API and no capture action. It assumes date generation from a known month length and atomic removal. Check real date arithmetic, schedule edits and read-time filtering in decisions.pure.ts and the owner adapter.

Run `bash tools/formal/check.sh` with optional `TLC_JAR` for a second checker. The first negative control weakens a guard. The Witness check must fail to demonstrate reachability. These checks exhaust the finite abstraction only. They do not execute TypeScript or prove provider behavior.
