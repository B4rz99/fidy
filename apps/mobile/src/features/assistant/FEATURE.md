# Assistant

Asistente lets the User talk with Fidy's hosted Agent in several conversations. `AssistantModel` owns
`chatAtom`; `assistantAtom` is what the app shows of it, and `assistantViewAtom` in `presentation.ts`
holds the answers, cards, reviews and conversation rows. The screens render those Atoms and own the fixed
texts: the suggested messages and the notices.

## Conversations

- Asistente opens ready for a new question, with the three most recent conversations below. "Ver todas"
  lists them by day. The conversation that was open stays open while Fidy runs.
- Above the suggestions, the "Avisos" row opens the [Notices](../notices/FEATURE.md).
- Each conversation has its own memory. It expires 30 days after its last use. WhatsApp messages do not
  appear here.
- The first message names the conversation. Its row shows the latest answer or, when it ends on a change,
  what became of that change. When the latest message has no answer, the row says that Fidy is thinking,
  could not answer, or does not know whether the change was made.
- A conversation opens at its latest messages. Earlier ones are read when scrolling up.
- When Consent ended a conversation, the message continues in a new one.
- Swiping a row left shows "Eliminar", which asks first. The row leaves at once. If deleting fails, it comes
  back with a toast that retries. Its Transactions stay. Several deletions run one after another.
  One whose message waits is deleted on the server after the answer under way, so that no message on its
  way brings it back. The server also refuses a first message that arrives after its conversation was deleted.
- A conversation left while its message waits, or was not sent, keeps that message in memory. It is there
  when the conversation is opened again. One with a message that was not sent is listed as "Sin enviar",
  also when Fidy's server never received it, and stays if deleting it fails. When a later message of the
  same conversation is answered first, the one that was not sent moves below it, where it can be retried.
- While the start lists a conversation as thinking and the app is not following its Turn, the list is read
  again every five seconds.
- Without a connection, Asistente says that it could not read the conversations. "Reintentar" shows a
  spinner while it tries again. When a refresh fails, the
  ones already read stay below a notice.

## A message

- `talking.ts` sends a message, follows its Turn until it ends, and acknowledges the answer once received.
- An answer that was lost is looked for before the message is sent again, so nothing is recorded twice.
- Messages are sent one at a time, also across conversations, because the server holds one Turn per User.
  A second message waits for the first answer.
- Screen readers say "Tú:" before the User's messages and "Fidy:" before the answers.
- When Fidy only asks something before recording a Transaction, its question is shown. Any other answer to
  a message that asks to record, without a Transaction recorded, is replaced by a notice that it could not
  be confirmed.
- A message has at most 4,000 characters, so that any text fits in the 16 KB the server reads.
- Writing the same words as a message that was not sent retries that message. A message shown as not sent
  is looked for again once the list includes its conversation.
- "Fidy no pudo responder." means nothing changed; "Reintentar" sends the message again. "No sabemos si el
  cambio se hizo." means a change may have been made; it is amber. "Consultar" only reads it, and is
  offered while the answer may still arrive. Once the server says the outcome is unknown, the notice asks
  the User to check.
- The day's limit restarts at midnight in Bogotá, and its notice leaves with the day. When it is spent, the
  message goes back to the composer, before anything written since. If the User leaves its conversation, it
  is listed as "Sin enviar", and opening it puts the message in the composer again. When the limit is spent on accepting a change, the change is dropped and the notice asks to request it again, also when
  the User had left and comes back to that conversation.

## Cards and changes

- The server answers with cards of at most five rows and the amounts of that moment. Later changes leave
  them alone. Each card opens its screen, in the month the card tells about; Inicio only has this month and
  the last one, so the spending of an older month has no button.
- After a change made without asking, the answer is one sentence per result with its facts: what was
  recorded or created, and what was refused and why. A created Budget also gets its card. One message can
  ask for several changes, and the answer covers them all.
- When the same message also asks for a change that needs confirmation, the `earlier` card holds what was
  already done. It is shown first, with its cards, and the question and its facts come after. Once the
  change is declined, the row in the list tells what was already done.
- Fidy confirms one change at a time. Asked for several that each need it, it makes the ones that do not,
  and answers that it can confirm only one.
- A forwarding address in an answer is underlined; tapping it copies it, with a toast. So is the link
  that connects an institution, which opens its page. Only those two are links, whatever the text says.
- "Confirmar" is coral when the change deletes something for good.
- Cards that name Categories wait until the Categories are known.
- A change that needs confirmation shows its facts, with the earlier value struck through. "Descartar", or
  another message, drops it. It can be accepted only while Fidy still holds its confirmation in memory:
  after closing the app the User asks again.

Commands: `message-draft`, `send-message`, `retry-message`, `answer-change`, `conversation`,
`conversations`, `ask-forget-conversation`, `forget-conversation`, `retry-forget-conversation`,
`hide-forget-failure`, `open-card`, `follow-link` and `hide-copy-failure`. `assistantView` in the state is what the screens show.

The local server answers with a scripted model (`assistant-model.test-fixture.ts`): it knows "gastos",
"presupuesto", "presupuesto de 400.000…" (with "y 400.000…" a second one is refused), "recuerda que…",
"pagos", "gasté 45.000…" (with "y 12.000…" it records two), "elimina…", "gasté 45.000… y elimina…",
"cabify fue…" and "falla".
