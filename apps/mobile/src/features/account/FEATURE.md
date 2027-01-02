# Account

What Ajustes shows about the User: Tu cuenta, Privacidad, Eliminar cuenta, and Fidy in pause.
`AccountModel` owns `accountRecordAtom` and `attemptAtom`; the screens and `fidy-app` read `accountAtom` and the texts of
`accountViewAtom`. The [session](../../session/FEATURE.md) owns `pausedAtom`, `accountErasedAtom` and
the fresh login.

- The User loads with Ajustes, Tu cuenta, Eliminar cuenta and the pause; the Consent and the
  disclosure the User accepted load with Ajustes, Privacidad and the pause. Ajustes and Privacidad call the
  authorization valid, and offer to withdraw it, only from a granted Consent. Entering a screen reads its
  part again and keeps the earlier value on screen meanwhile. A load that fails says so, keeps what it
  had, and `refresh` tries again; its part is `Retrying` until the answer.
- `logins` lists every way this User logs in. Apple is not `usable` on Android, through
  `SignsInWithApple`: the account shows it, but no button offers it. With no usable login, the text says
  where to do it instead. A provider without an email and a WhatsApp login without a number have no
  `contact`. The screens offer one button for each usable login, and the model takes the chosen one and
  ignores a login that is not usable. `fidy-app host --platform android` runs without Apple.
- Withdrawing needs its window. It keeps the WebSession and leaves Fidy in pause. When the answer is
  lost, the session reads the Consent again before `withdrawal` says `Failed`; `Unknown` means that
  nobody answered, and becomes `Failed` when a later read shows a granted Consent. Retrying reads the Consent first, because the decision may have changed.
- Erasing the account and authorizing again need the checkbox and a login. Authorizing again also needs
  its window and the disclosure the User read. The login uses the providers and WhatsApp of the
  login screen. A provider login sends the intent `reauthenticate`, so it never creates a User or issues
  a BackupRecoveryCode.
- `login` says which action is under way and its step. It can be cancelled until the step is `Sending`.
  Closing a provider's sheet shows no failure.
- `failure` keeps the action, the method and the reason of the last attempt. `OtherUser` means that the
  login was of another User, or of a provider account that no User has, and nothing was sent. `Failed` means that the server did not do it.
  `Unknown` means that the app could not find out, so nothing may say that the account is the same. It
  stays `Unknown` in later attempts until the server answers about the Consent.
- Opening a window or changing screen clears the checkbox, the window and a seen failure, and cancels a
  login that has not sent its action. So do logging out, losing the session and unlocking after an
  absence. The window of a renewal stays open while the renewal is sent, and it does not open while an
  erasure is sent.
- Ajustes, Tu cuenta, Privacidad, Eliminar cuenta and the pause show what is being sent and its failure,
  so a User who went back still learns the result. `isSeen` says whether the User had the failure in view:
  one that arrives on another screen, behind a window of Privacidad or while Fidy is away waits until it is.
  Leaving the screen, opening a window and the lock drop only a seen failure.
- `attemptAtom` lives in the session's `userRegistryAtom`, so a pause that arrives while an erasure is sent
  keeps its progress and its failure, and a logout makes both unreachable. What belongs to a renewal is
  dropped once the pause ends.
- One sensitive action or withdrawal is sent at a time. Retrying a withdrawal cancels a login that has not
  sent its action, and its toast has no "Reintentar" while one is sent.
- After an erasure `erased` stays true, without a session, until the User acknowledges it or a new login starts.
- A recording that was not sent before the pause waits in the phone and is sent after authorizing again.
- Dates are in the User's words and in Bogotá time. Ajustes stops mentioning the trial once it is over;
  Tu cuenta says when it ended.

## Screens

- **Ajustes** starts with the User's first known email or number and how they log in, then opens Tu
  cuenta and Privacidad. The unlock switch and "Cerrar sesión" belong to the
  [app lock](../app-lock/FEATURE.md).
- **Eliminar cuenta** is the same screen from Tu cuenta and from the pause. With several logins it shows
  one button for each.
- **The login route** shows the pause or the end of an erasure instead of the login, so neither exists
  inside the tabs. Going back to it clears what Eliminar cuenta had asked.
- Ticking the checkbox scrolls to the login buttons, which the accepted text can push out of view. A failure on
  screen keeps its place instead.
- A pause, or its end, that arrives on Eliminar cuenta leaves the User there; going back opens the pause or Inicio.
- While a login goes through WhatsApp, the login's own "Confirma en WhatsApp" takes the whole screen. A
  provider's sheet opens over the buttons, which stay disabled until the action ends.
- A withdrawal that was not saved shows a toast with "Reintentar", which stays after leaving Privacidad and
  appears only on the focused screen, also in Tu cuenta and Eliminar cuenta. A failed load, erasure or renewal shows
  a notice where the User asked for it.

Commands: `open <tu-cuenta|privacidad|eliminar-cuenta>`, `account-window
<authorization|withdraw|renew|close>`, `account-tick <on|off>`, `withdraw-consent`, `retry-withdrawal`,
`hide-withdrawal-failure`, `erase-account <method> --as <name>`, `renew-consent <method> --as <name>`,
`acknowledge-erasure` and `write-to-fidy`. `back` returns from Eliminar cuenta to the pause. `cancel`, `reopen-whatsapp`, `privacy-policy` and `refresh`
also serve this feature.
