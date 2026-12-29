# Upload

Sending Fidy a bank statement (CSV or Excel) or the photo of a receipt from the phone. `UploadModel`
owns `sentFilesAtom`; `uploadAtom` is what the screens and `fidy-app` read, and leaves out the bytes of
the files. The server reads every file (see
[ingestion](../../../../server/src/ingestion/FEATURE.md)); the app never looks inside one.

## Choosing a file

- The button beside the title of "Registrar" opens "Subir", with a statement, the camera and the photos. The camera
  and both pickers are the phone's own. "Subir" closes before one opens and comes back when it is
  cancelled. On iOS a picker opened over a pop-up is torn down with it when Fidy locks, and Expo then
  never answers.
- The camera asks for permission the first time. After a refusal, a pop-up offers the photos or the
  phone's settings. Choosing a photo needs no permission.
- A photo is sent as a JPEG with its longest side at 2000 pixels at most, which stays inside the size the
  server accepts. The copies the phone makes of a chosen file are deleted once read, and any that a
  closed app left behind are deleted when it opens again.
- Android can close Fidy while its camera or a picker is open. Fidy then opens again without the file, which
  has to be chosen again. Recovering a photo with Expo's `getPendingResultAsync` was tried on an emulator
  and returned nothing.
- One picker opens at a time. A file handed over after its User logged out is forgotten. One handed over
  while Fidy is locked waits, and Fidy still opens in Inicio.
- A statement over the 5 MB the server accepts is refused before it is read. Android's picker also offers the
  types its file providers report for a CSV, because it filters by them; the server decides by content.
- Choosing a file opens Movimientos, where its card is. A file the phone could not hand over gets a failed
  card there too.

## Following a file

- `PUT /ingestion/files/:id` sends the file under an id the app creates. The app then asks for that
  submission until the server settles it: every second for a minute, then every five for at least nine more. A question Fidy
  does not answer is asked again, so a short loss of connection never makes an accepted file look failed.
  After the last question the card says "Fidy sigue leyendo el archivo" (or "la foto") without the colors of a
  failure or a toast, because the server may still be reading. "Reintentar" there keeps the same id. Sending has a
  deadline of two minutes instead of the usual fifteen seconds, because a phone's connection can be slow.
- The card shows that Fidy is reading, how many movements it recorded, or why it could not. Tapping a
  recorded one reads its movements, a page at a time, and offers to review the ones that need it.
- A file waits as "Leyendo" while Fidy is locked. Unlocking or coming back sends it again under the same id,
  and so does a card that says Fidy is still reading.
  Every attempt checks that its WebSession is still the current one, so a file never reaches the next User.
- When its movements cannot be listed, the card still says how many were recorded, and the pop-up offers to
  try again. The same happens below the rows when a later page fails.
- A statement whose reading broke after recording some rows shows those rows as recorded and says
  "No pudimos leer el resto", also in its toast and its pop-up. That card stays even when all its rows need review.
- The cards and the notice of "Por revisar" scroll away with the movements. A new card, or a failure
  announced elsewhere, brings the list back to its top.
- When every movement needs review there is no card once the notice of
  ["Por revisar"](../needs-review/FEATURE.md) shows them. If that cannot be read, the card stays;
  tapping it opens "Por revisar" and removes it.
- An outcome that arrives while the User is outside Movimientos also shows as a toast. A failure shows it in
  Movimientos too, because its card may be out of view above the list. The cards make room for that toast, so at the
  top of the list both can be read and used.
- Inicio, Movimientos and the review queue reload when a file is recorded.

## Failing

- A file the server refused, could not read or found no movement in needs another file: "Otra foto" opens "Subir" and
  "Elegir otro" opens the statement picker. Spent free photos or statements offer nothing.
- When Fidy does not answer, "Reintentar" sends the same file under the same id, so a file that did
  arrive is never recorded twice. If the server settled that submission as failed, the retry uses a
  new id.
- Files live in memory: closing Fidy or ending the WebSession loses the cards. A file the server already accepted
  is still read, and what it records appears in Movimientos.

`PhoneFiles` is the feature's seam. `phone-files.adapter.ts` uses Expo's pickers, and
`phone-files.fixture.ts` answers for them in `fidy-app`.

Commands: `upload <statement|camera|photo> --file <path|cancel|deny|fail>`, `upload-window
<sources|camera-denied|StatementSubmissionId|close>`, `retry-upload <StatementSubmissionId>`,
`dismiss-upload <StatementSubmissionId>` and `hide-upload-failure <StatementSubmissionId>`. `more` reads the
next page of an open recorded pop-up. `seed
--receipt <read|incomplete|several|unreadable>` sets how the local server reads the next receipts.
