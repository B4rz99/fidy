# ReplyRace

CO-02/05–08 and RC-04/05. Successful redemption of a support recovery pairing revokes the original session atomically. A consumed confirmation cannot authorize another write after a lost response. A refusal and an authorized cached response are both safe. Approval without redemption leaves the original session unchanged. The model assumes atomic confirmation consumption and omits external side effects and new proof issuance.

Run `bash tools/formal/check.sh` with optional `TLC_JAR` for a second checker. The first negative control weakens a guard. The Witness check must fail to demonstrate reachability. These checks exhaust the finite abstraction only. They do not execute TypeScript or prove provider behavior.
