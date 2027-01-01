# Needs Review

"Por revisar" shows, one at a time, the movements Fidy received but could not record by itself. The
User completes and confirms each one, or skips it. `NeedsReviewModel` owns `reviewQueueAtom`;
`needsReviewAtom` is what the screens, the tab badge and `fidy-app` read. The route is above the
tabs. Skipped and expired items are listed only on the web.

## The queue

- `GET /ingestion/review-workspace` returns the pending items, up to 50, and the count of all of them. The
  badge on Movimientos and the notice above its list, also during a search, show that count, less the answers being sent.
- The queue is read when a WebSession starts, on entering Inicio or Movimientos, when Fidy comes back or is
  unlocked, on refreshing Movimientos, and after each answer the server accepts. That last read brings the
  items beyond the first 50; if it fails with none left to show, the screen offers a retry.
- While one item is open the model reads the next (`ahead`), so answering shows it at once even
  if the server is slow. A failed read ahead is not reported: opening the item reads it again.
- An item opens even if its original could not be read, so it can still be answered.
- Leaving the screen or unlocking Fidy closes the open item and drops the facts typed in it.

## Answering

- The screen shows what Fidy received, a question for the first missing fact, and every fact. The amount,
  its Currency, the direction and the day are required to confirm. The category is
  automatic unless the User chose one. The original time stays when the day does not change.
- "Moneda" always shows, so the User can correct a Currency Fidy misread. Its pop-up offers the codes of the five
  usual ones and every Currency, searched by code or Spanish name without regard to accents (`currencies.ts`).
  A chosen Currency outside those five comes first, selected. The suggestions hide while the User searches.
  While the Currency is unknown an amount keeps up to four decimals; choosing one that allows fewer asks for it again.
- Days are those of the time zone the item was captured in. A day that has not arrived there counts as
  missing, because the server refuses it.
- Entering Por revisar reads the queue again, so what arrived since the last read is there.
- "Confirmar" is optimistic: a toast confirms it, the next item opens, and the answer is sent
  in the background. Once the server settles it, Inicio and Movimientos reload.
- "Omitir" waits four seconds before it is sent. "Deshacer" cancels it and returns to that item with
  its facts, or leaves it open for the next visit when it is tapped on another tab.
- The server does not remember a retry key for these answers. When it refuses one, the model reads the item:
  if it already has the outcome the User chose, the answer counts as applied. A confirmation counts only
  when an earlier attempt of this app may have recorded it with the same facts. If another client
  changed it, the answer is sent once more over the new revision.
- An answer that finally fails puts the item back in the queue and the count, and a toast offers
  "Reintentar", which sends the facts as they are if that item is open again. An item resolved or expired elsewhere shows "Este pendiente ya no está disponible".
  Swiping the toast up hides the failure until Fidy comes back from the background.
- Unsent answers live in memory: closing Fidy or ending the WebSession loses them and the items stay
  pending. An attempt runs only while its WebSession is current.

Commands: `open por-revisar`, `review` with any of `--amount`, `--currency`, `--direction`, `--day`,
`--category` and `--counterparty`, `review-fact <fact|close>`, `search-currency <text>`, `confirm`, `skip`, `undo-skip`, `leave-reviews`,
`retry-review`, `hide-review-failure <NeedsReviewItemId>` and `refresh`.
