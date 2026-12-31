# Recurring

Recurrentes shows the User's recurring payments on a month calendar and lets them confirm the ones
Fidy detected, mark a payment as made, and create, edit or stop a plan. `RecurringModel` owns
`recurringAtom` (the month as last read) and `recurringEditingAtom` (the picked day, the open window,
the form and the edits not yet saved). The screens only render those Atoms and the views derived from
them in `presentation.ts` and `window-view.ts`.

## The month

- The route `recurrentes` sits inside the Presupuestos tab, so the tab bar stays. A calendar button
  in Presupuestos opens it, with a dot when there is a detected series without an answer.
- The model reads the recurring document and projects its occurrences with the server's own planning
  rules, published through `@fidy/server/client`.
- The month follows the calendar unless the User chose another. A failed refresh keeps the month.
- "Por pagar" and "Pagado" add only expenses, once per Currency. An amount still to confirm adds nothing.
- A payment made in part on the web says "Parcial" and how much is left. Marking it pays the rest, or
  settles its last part when nothing is known to be left. When a part has no Transaction, the server links
  none to the rest, so the app does not ask for one.
- When the server could not decide every automatic match of the month (`monthMatchesComplete`), a notice
  above the list says that a payment may already be made.
- Picking a day lists only its payments and hides the totals.

## Editing

- `sending.ts` keeps the edits not yet saved in one list, in the order they were made. The month shown is
  the month read plus that whole list (`shownRecurringAtom`), so every edit is made on what it will be
  saved on.
- Confirming, dismissing, marking, unmarking and stopping wait four seconds before they are sent, so
  "Deshacer" sends nothing. Another edit ends that wait. Creating and editing are sent at once.
- Only the first edit of the list is sent. When it fails, the list stops: its edits stay on screen, the
  payments they change say "Sin guardar", and "Reintentar" sends the list again. A new edit, or the end of
  its four seconds, also does. No edit is compared with, replaced by or sent before another.
- The app never decides whether an edit is still needed. It sends each one as it was made, with
  `expectedRevision: "latest"`, and the server fits it to the document and the automatic matches of that
  instant (`recurringEditOver`). A payment that Fidy matched meanwhile is not paid twice. The app uses the
  same rule only to draw the month.
- An edit keeps its retry key until the server answers, so one without an answer is applied once. The server
  forgets keys after 24 hours: an edit without an answer that is retried later is applied again. A refused
  one gets a new key, because the server repeats a refusal to the same key.
- An answer older than the month in memory does not replace it.
- An edit refused again after "Reintentar" is given up: the month goes back and "No pudimos guardarlo"
  stays, without "Reintentar", until it is swiped away. The list goes on with the next edit. If another
  edit can be retried, its notice is shown and hidden first.
- The server changes nothing when the result is already there: the payment is paid, its mark is gone, the
  series has an answer, or the plan is stopped. A mark without a Transaction pays what is left when it is
  saved, when a part of it was already recorded.
- An edit that always fails holds back the ones after it until Fidy is closed.
- "¿Cuál fue el movimiento?" offers up to six Transactions in the payment's Currency that no other payment
  uses in the months of those Transactions: first those with the plan's name from twenty days before it on, then those within twenty days of
  it. Marking without one uses the amount left.
- Confirming a detected series creates a monthly plan from its last charge. That charge cannot be
  unmarked until the plan is saved.
- Edits not yet saved live in memory: closing Fidy or ending the WebSession loses them.

## The form

- The form opens in the `recurrente` route above the tabs. Leaving it, or the app lock, discards the draft.
- A new plan starts on the picked day unless it has passed. Its name is also its Counterparty, which is
  what the server matches Transactions with. Once saved, the month of its first date is shown.
- Renaming a plan made by hand also changes its Counterparty while both were the same. A plan made from a
  detected series, or with its own Counterparty from the web, keeps it.
- Marking or editing a payment whose mark no longer matches its Transaction makes the server drop that mark
  while it saves the edit. Changing also the next ones drops theirs. That Transaction is offered again when
  marking the payment.
- Saving an edit asks whether it applies to this payment or also to the next ones. The server refuses to
  change a paid payment, so its date is fixed and only the next ones can change.
- "Este y los próximos" keeps the original day, such as the 31st, when neither date nor frequency changes.

Pausing, skipping, partial payments and following a stopped plan again exist only on the web.

Commands: `recurring-month <previous|next>`, `recurring-day <YYYY-MM-DD|all>`,
`recurring-window <detected|payment|mark|stop> <key>` or `close`, `answer-detected`, `mark-payment`,
`unmark-payment`, `stop-recurring`, `undo-recurring`, `retry-recurring`, `hide-recurring-failure`,
`recurring-form <new|key>`, `recurring-draft`, `recurring-form-window`, `save-recurring` and
`close-recurring`. `recurringView` in the state is the month as shown, `recurringWindowView` the open
window, and `recurringFormView` whether the form can be saved.
