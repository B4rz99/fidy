# Transactions

Movimientos lists the User's Transactions, finds them, and corrects or deletes one. `TransactionsModel`
owns `historyAtom` (the loaded page), `historyFiltersAtom` (what the User asked for) and
`historyPanelAtom` (what is open over the list);
`CorrectionModel` owns `correctionsAtom` (the open correction and the ones not yet saved). The
screens only render them and call the models. This slice also owns the rows and the day
list that Inicio shares; the paging they share is in `src/session/ledger-client.ts`. Inicio writes
`historyFiltersAtom` when a bar opens Movimientos.

The route puts a `notice` above the list: the movements waiting for review, from the
[needs-review feature](../needs-review/FEATURE.md).

## Finding

- The history reads `GET /transactions`, or `GET /transactions/search` with two or more characters of
  text, newest first, `historyPageSize` records per page, following the server's continuation. The
  server matches the Counterparty and the notes without regard to case or Spanish accents.
- The filters are a period, a kind and a Category. Without a period the list shows everything. A
  period resolves in the User's time zone. Each active filter is a pill that removes it. A correction
  that no longer matches the kind, the Category or the period leaves the list at once.
- Typing waits 300 milliseconds before asking. An answer to an older question never replaces a newer
  one, and a search that fails never shows other results: the list becomes a retry.
- `historyPanelAtom` says whether "Filtros" or the empty search field is open. Leaving Movimientos or
  unlocking Fidy closes it, through `CorrectionModel.followRoute`. Opening "Filtros" after a failed load tries it again, which brings the
  Categories; it reports them missing only when that fails too.
- A refresh that fails keeps the list and shows a retry above it. Returning to Movimientos when
  its list could not be loaded tries again; after a failed refresh the notice stays.
- A Category bar in Inicio opens this list with its Category and period as the only filters, and
  "Gastado" in a Budget with its Category and calendar month (`2026-12`). The
  filters live outside the route, so returning to the tab keeps them.

## Correcting

- Tapping a Transaction opens the "+" form with its facts, in the `correccion` route above the tabs.
  It has no automatic Category, and the amount keeps the Transaction's Currency and its decimals.
- A card in Asistente can open a Transaction this list has not loaded: it is read first, and Movimientos
  opens when it no longer exists. Leaving that correction returns to Asistente.
- "Guardar" waits for a change. An amount of zero is refused. Leaving with changes asks first: the back
  button and Android's system back ask, and the iOS edge swipe is off while there are changes.
- The original time stays when the day does not change; another day starts at midnight there.
- A correction is optimistic: this list and the one in Inicio show it at once, a toast confirms it, and it is sent in the
  background, one at a time, with only the facts that changed. Each attempt first reads the
  Transaction and sends them over that version, so no correction depends on how an earlier one ended.
  The attempt has its own retry key, and its automatic retries reuse it.
- Once saved, the server's version takes its place in both loaded lists. This list keeps its pages and
  reads again only when it was already loading, when a text search is active or when the
  Transaction is not in it. Inicio always reloads from its first page, and its totals change
  only then. Until that reload Inicio shows corrections only of the Transactions it has loaded.
- When it fails the list shows the Transaction as it was last loaded and a toast offers "Reintentar".
  With several failures the toast shows the oldest first. A later correction takes over the facts it
  also changes: the failed one keeps only the rest, or disappears. That happens when the later one is
  saved with "Guardar" and again when the earlier one fails, so a retry never sends a value the User
  already replaced in the app. It does replace one saved from another client.
- When another client linked the Transaction to a second one, the server answers with the identity of
  the one it shows. The correction still goes to the Transaction the User chose.
- A refused save reads the Transaction and tries once more by itself, in case it changed in between.
- An attempt that finds the Transaction gone drops its corrections and its row, and a toast without
  "Reintentar" says "Este movimiento ya no existe" until it is swiped up.
- An attempt runs only while its WebSession is current: a later one would carry the bearer of
  whoever logged in.
- Swiping the toast up hides that failure until Fidy comes back from the
  background.
- Corrections not yet saved live in memory: closing Fidy or ending the WebSession loses them.
- Unlocking Fidy closes an open correction and its draft.

## Deleting

- Deletion asks for confirmation and waits for the server, because it cannot be undone. A failure
  stays on the question, which can be answered again, unless unlocking Fidy closed it. A Transaction the server no longer has counts as
  deleted. One linked to another by Reconciliation is refused, and the question says so.

Commands: `filter` with any of `--text`, `--period`, `--direction` and `--category` (`all` removes
one), `clear-filters`, `panel <filters|search|close>`, `more`, `refresh`, `correct <TransactionId>`, `draft` and `detail` (they act on the
open correction), `save`, `back`, `delete`, `answer <accept|cancel>`, `retry-correction` and
`hide-correction-failure <key>`.
