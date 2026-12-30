# BudgetMonth

BG-04 checks both monthly latches through arbitrary revisions, including a direct jump to 100% followed by deletion. The negative control lets a decrease reset the latch. One budget has cap 10, two months and two currencies. The witness reaches the second month after a currency change and a drop from 100%.

BG-01–03 and BG-05–07 are partial. Refresh assumes a single effective row, replaced after a correction or link. Advance copies the cap implicitly and freezes the prior currency. The adapter tests exercise actual joins and persistent crossings. Group version selection, time zones and multi-row aggregation remain outside the model.

Run `bash tools/formal/check.sh` with optional `TLC_JAR` for a second checker. The first negative control weakens a guard. The Witness check must fail to demonstrate reachability. These checks exhaust the finite abstraction only. They do not execute TypeScript or prove provider behavior.
