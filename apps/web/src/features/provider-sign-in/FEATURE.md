# Provider Sign-In

One module owns browser sign-in through Google, Microsoft or Apple: the headless owner in
`sign-in.ts`, the popup and its verification in `popup.ts`, the `useProviderSignIn` hook and the
presentation pieces (provider choices, Consent check, feedback, recovery code) that the login,
linking and OAuth review screens compose. Each screen lays out its own pieces.

Purposes are closed: account (login or signup), link and approval. The module performs each
purpose's final step itself (complete, link or `POST /web/oauth/connect`) and reports the result
once through `onSettled`. Linking accepts Google and Microsoft only. Gates are open or Consent; the
Consent gate owns the checkbox and binds acceptance to the revision on screen, so a new revision
unticks it and the revision sent to the server is the one the User accepted.

## Popup and return

The popup opens synchronously in the click handler and closes on every exit: unmount, `pagehide`,
authentication end and superseded attempts. The hook returns the mounted ref callback that attaches
this lifetime to the composed screen. Login attaches it above its access methods, so a provider
button on the email or WhatsApp screen returns to the main screen and starts the sign-in with the
same click.

The provider sends the popup to the return page, which announces the return on a `BroadcastChannel`
and closes itself. The announcement carries no proof: it only wakes the next status check. Without
it, the status is checked every five seconds until the pairing expires.

## Waits and lost answers

- A rate-limited status check or account completion waits for the time the server asks and then
  repeats, unless the pairing would expire first. Linking and approval do not repeat.
- A status check without an answer counts as pending, and checking continues.
- A lost answer to the final request is "uncertain", because the account, link or connection may
  exist. An unreadable answer to a link or an account completion is also "uncertain".
- Cancelling before the final request is "cancelled". Cancelling during it is "uncertain" for an
  account or a link; an approval says that the request is still available.

## Issues

One `issueSeverity` table classifies every issue; a blocked popup is always a warning. A stale
session carries its "Iniciar sesión de nuevo" action inside the feedback piece. Only the invoked
button shows the waiting label, and sensitive proof stays with the mounted owner.

The server answers a changed policy, a lapsed request and an invalid pairing with the same refusal
when a sign-in starts. For an approval this is `startRefused`: the OAuth review reads the request
again, shows the current policy and keeps the chosen permissions and duration. If the request is no
longer valid, the review says so. Login rereads its disclosure after a refused signup.
