# Notices

"Avisos" shows, inside Asistente, what Fidy told the User outside a conversation. `NoticesModel` owns
`noticesRecordAtom`; `noticesAtom` and `noticesViewAtom` are what the screens, the tab badge and `fidy-app` read.

- The start of Asistente has an "Avisos" row with the newest text and the unread count. It appears only
  when there is a Notice. The Asistente tab shows the same count.
- The row opens every Notice by day, newest first. Opening marks them seen; those that were new keep the
  "Nuevo" label until the list closes. They can be read again until the server's retention ends.
- The server keeps one seen state for the app, WhatsApp and agents. What WhatsApp confirmed it delivered is not new here,
  and what is seen here before WhatsApp sends it is not sent there.
- Ten kinds are listed: `Welcome`, `ForwardingAddress`, `ManualForwardOutcome`, `UnsupportedSender`,
  `GmailForwardingVerified`, `ProviderLinkReminder`, `SupportedSendersChanged`, `OAuthConnectionExpiring`,
  `TrialPeriodEnding` and `CaptureNeedsReview`. The others only concern WhatsApp itself.
  Email that arrives by automatic forwarding produces one only when it needs review.
- Notices are read when a WebSession starts, on every change of screen, on coming back to Fidy or
  unlocking it, after an answer of Asistente, and on refreshing Asistente. A read that fails keeps the
  Notices already shown, and the list says "No pudimos actualizar tus avisos.".
- Marking is retried while the server does not answer, and every later read marks again what was seen
  here and the server still has as unseen. Meanwhile the count does not come back.
- Opening a conversation closes the list, so what arrives behind it stays new. What is read while Fidy
  is not on screen stays new too, until the User comes back to the list, also when it cannot be read again.
- When the last Notice is gone, the list closes once it is in view and Asistente shows its start.
- "Ver la guía de Gmail" opens the docs, and "Ver los bancos compatibles" the step of that page that
  lists them. "Abrir Por revisar" opens that screen. Its arrow returns
  to Asistente when Avisos was left open there and Asistente was the last tab, and to Movimientos otherwise.
- The Forwarding address that Asistente tells when the User activates email is not new here.
- The Forwarding address copies on tap through the Asistente's `follow-link`, with its toast.
- The first read that fails shows nothing; the next one tries again.

Commands: `notices <open|close>` and `follow-notice <Review|GmailGuide|SupportedBanks>`. `noticesView` in
the state is what the screens show. `seed --notices <full|worst-case>` fills the local server.
