# Budgets

Presupuestos shows the User's Budgets month by month and lets them plan, correct and delete each
one. `BudgetsModel` owns `budgetsAtom` (the month as last read) and `budgetEditingAtom` (the opened
Budget Group, the open editor and its window, and the edits not yet saved). The screens only render
those Atoms and the views derived from them in `presentation.ts`.

## The month

- The model reads `GET /budget-status` for one month in the User's time zone. The month shown
  is the current one, and follows the calendar when the app returns to the foreground or a new month
  begins, unless the User chose another or is editing a Budget. Changing it replaces the plan. A
  failed refresh keeps the month and shows a retry. When an edit has also failed only its toast is
  shown, and its "Reintentar" reads the month again too.
- "Total del mes" compares every outflow Transaction of the month with every Budget, once per Currency. Two
  Currencies are never added. A Budget Group adds only its own Budgets.
- A percentage rounds down, and up once the cap is exceeded, so "100 %" never hides an excess. From
  80 % on it is shown as a warning.
- "Sin presupuesto" lists the Categories with outflow Transactions and no Budget. "Asignar" starts one there.
- A tap on a Budget Group opens it inside the tab, not in a route, so the tab bar stays. Android's
  system back closes it. A month without that group shows the month instead.

## Editing

- A Budget opens in the `presupuesto` route above the tabs. Leaving it discards the draft.
- A new Budget first asks for its Category and leaves out Ingresos and the Categories that already
  have one. It then takes the usual Budget Group of that Category, unless it was started from a group.
- An amount applies from the month shown on. While it is being sent, only that month shows it, except
  for a new Budget, which later months show too. Earlier months know that its Category is taken.
- A Budget moves only to a group of its own Currency. A new one is not offered a Currency in which its
  Category already has a Budget, because the server would refuse a second one.
- "Gastado" opens Movimientos with that month, that Category and "Gastos" as its filters. Movimientos
  has no Currency filter, so spending in another Currency is listed too.
- A Budget Group's name and Currency are drafted in the model (`groupDraft`), for a new group and for
  the opened one. A Currency change applies from the month shown on and converts no amount, so it is
  confirmed first. The spending in the old Currency is left without a Budget, and "Asignar" plans it again.
- A Currency is not offered when a member's Category already has a Budget in it or an amount has more
  decimals than it admits. The server may still take that one when the group changes Currency again before the
  amount applies, which the app does not know. Searching for it says so. A group cannot take
  the name of another one, in any Currency: a rename never joins two groups. Budgets join one by moving.
- A Currency change is the only edit that waits. Its confirmation stays open until it is saved
  (`currencyChange`) and says whether the connection failed or the server refused it (`Failed`, `Refused`), so no edit is ever made over a Currency that was not saved. Confirming again after no answer repeats the same request.
  When the month read meanwhile shows that the group already changed, it closes instead.
  Meanwhile nothing else about Budgets can be changed, and leaving Presupuestos or unlocking Fidy keeps the confirmation
  for the return. Closing one that failed reads the month again, because the change may have been saved.
  Once saved, the edits still pending take the new Currency.
- A Category can have two Budgets that share a Currency in the month shown when one starts later. Only
  the one of that month is shown there. Every edit therefore names a Budget by its id, which the app
  makes when the editor of a new Budget opens. A Budget Group is every Budget with its name, in any
  month: a change of the group names one member and the server finds the others. When another client deleted
  that member, the next one is named.
- Every other edit is optimistic: the month shows it at once, a toast confirms it, and it is sent in the
  background, one at a time (`sending.ts`). When one fails, those queued behind it fail too, because they
  were made on top of it, and they stop showing. "Reintentar" sends every failed edit again in order.
- A later edit changes the failed ones before their retry (`superseding.ts`): it removes what it replaces
  and the Budgets it deletes, and carries over the new name or Currency of a group. A failed name outlives a later change of only the Currency. The failed creation
  of a Budget planned again in another month becomes an amount of the new one.
- An edit without an answer keeps its retry key, so the server applies it once. One that the server
  refuses, such as an edit of a Budget that another client deleted, is offered once more under a new key.
  A second refusal ends it, and the month shows what is saved.
- Deleting a Budget Group deletes its Budgets of every month, one request each. When one
  fails the month is read again, and a retry deletes the ones that are left. One already gone counts as deleted. Transactions are never touched.
- Edits not yet saved live in memory: closing Fidy or ending the WebSession loses them.

Commands: `budget-month <previous|next>`, `budget-group <name> <Currency>` or `close`,
`budget <CategoryId> <Currency>`, `new-budget`, `budget-draft`, `budget-window`, `save-budget`,
`close-budget`, `budget-movements`, `delete-budget`, `budget-group-draft`, `save-budget-group`, `delete-budget-group`,
`retry-budget` and `hide-budget-failure <key>`. `budgetEditorView` in the state says which Categories
and groups the editor offers and whether it can be saved, and `budgetGroupDraftView` which Currencies
are unavailable, whether the name is taken and what the confirmation says. `save-budget-group` asks
for that confirmation, and accepts it when sent again.
