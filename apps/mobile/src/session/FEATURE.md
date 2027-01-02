# Session

The app's WebSession owner. It starts an app pairing, runs the approval step its caller supplies,
redeems the pairing, keeps the returned bearer in secure storage, projects the signed-in User into
`sessionAtom`, and retires everything on logout. `BearerCustody` sits between secure storage and
everything that uses the bearer, and supplies it to transport through `BearerSource`.

- Custody stores the bearer with whether unlock protects it. `usable` returns a protected bearer
  only after the User passed the check and while they have not been away for five minutes; transport and
  the owner read that, and get none when secure storage cannot be read. Only logout
  sends the bearer of `storedIgnoringGate`, because it must revoke the WebSession even when the app is
  locked. The others only look at it: the check that refuses a second login, whether anything is still
  stored when the server refuses a WebSession, and whether the stored bearer is still the one a late
  answer was about. That last one does not fail when secure storage cannot be read; the rest do. `gate` never fails: it
  answers from memory and the clocks with the last protection read. A new bearer is never protected.
  The [app lock](../features/app-lock/FEATURE.md) tells custody when the User passes the check,
  leaves Fidy and comes back. `isAway` says whether the User cannot see Fidy: it is not in front, or
  it is locked.

- The stored session also holds an `outbox`: opaque entries a feature needs to send later. Custody
  gives it out under the same rule as `usable`, a new bearer starts it empty, and it is deleted with
  the bearer. The owner's `whileCurrent` runs a write only while its session is current, so an entry
  never reaches the next User.
- Login is refused while a bearer is stored.
- Redemption polls once immediately, then at the server's interval, and honours the retry delay
  on rate limiting. A poll that fails in transport, at its deadline or with a 5xx is logged and
  polling continues until the pairing expires, because the app may be in the background while the
  User approves. The last wait is lengthened so that the last poll lands three seconds before expiry,
  as long as answers take up to three seconds. That leaves time for its answer and for a phone clock
  slightly behind the server. No wait is shorter than the delay the server last asked for, so a rate
  limit near expiry can move the last poll earlier or later. An answer that does not decode fails as
  `Unavailable` at once.
- The server gives expired, refused, redeemed and unknown pairings one answer. The caller chooses
  what a refusal means: `final`, used by Apple, Google, Microsoft and `login --as`, ends the login;
  `askAgain`, used by WhatsApp, polls once more after the interval, because the server can expire the
  code before the phone does and refuses while an earlier unanswered poll still holds the pairing. If
  the pairing has expired by the phone's clock it reads as expired, and a second refusal is final. A
  phone clock several seconds behind the server can therefore show an expired code as refused.
- The bearer is disclosed once, so a poll whose answer was lost may have consumed the pairing. A
  refusal that ends the login after it reports `RefusedAfterLostAnswer`, and each login decides what
  to tell the User. The bearer never reached the app, so the app cannot end that WebSession; it lasts
  until it expires or the User closes every session.
- Cancelling a login after its bearer arrived, or failing to store the bearer, revokes the
  WebSession on the server for at most three seconds, then deletes the bearer and projects no User.
  A failed revocation is logged and ignored. Cancelling while a redeeming poll is in flight is a
  lost answer.
- Logout revokes the WebSession on the server; a server that already forgot it still retires
  locally. Any other failure leaves the session in place so the User can retry.
- Reading state while signed in reloads the User. If the User does not load for a reason other than a
  `401`, such as no connection, state keeps the last projection.
- A `401` does not say why, so `endIfCurrent` reads `GET /web/consent` with the stored bearer before it
  decides. A withdrawn Consent pauses Fidy; another `401` ends the session with its notice; no answer,
  or a Consent that is still granted, changes nothing and fails as `Unavailable`. Requests refused
  together share one decision. When the phone lost its stored session, it ends without asking.
- `Paused` carries the withdrawal and when the account is erased. It replaces the Atom registry, so no
  financial data or running work survives, and keeps the bearer, its protection and the outbox. Custody
  then lends no bearer to transport, so no feature can send an ordinary request; only the Consent,
  account and sensitive routes use the bearer, under the same unlock gate. Reading state while paused
  reads the Consent again, and a renewal made on the web signs the User in. A login of a withdrawn User
  ends in `Paused`.
- `userRegistryAtom` holds a second registry that passes from one Atom registry to the next when a pause
  starts or ends, and is new after a logout, an ended session or an erasure. It keeps only what a pause of the same
  User must not lose, which is the sensitive action under way; never financial data or a bearer.
- Erasing the account and renewing the Consent need a fresh login (`fresh-login.ts`). It pairs as a login
  does and keeps the new bearer only in memory. It reads `GET /web/user` with both bearers and acts only
  when they are the same User. Until the action is sent, cancelling or failing revokes the new WebSession
  and changes nothing else. Once sent, the action cannot be interrupted. Biometrics never count as
  freshness.
- An erasure deletes everything stored and sets `accountErasedAtom`, which outlives the registry until
  the User acknowledges it or a new login starts. Without an answer, but not after a refusal, the same request is sent once more,
  because the server repeats its receipt to the WebSession that asked. Only a receipt counts as erased. Otherwise the new
  bearer reads the Consent: an answer means that the erasure was not admitted, and a `401` or silence is
  `Unknown`, because a WebSession may end for another reason.
- A fresh login that fails, other than by cancelling, asks the server about the stored WebSession, so a
  session that already ended never reads as an unchanged account.
- A renewal replaces only the stored bearer, revokes the old WebSession and loads the User. Without a
  clear answer, the new bearer reads the Consent to decide, and a read that fails is `Unknown`. It replaces the bearer only while Fidy is
  still in the pause it started from and nobody is logging out; otherwise it revokes the new WebSession.
- When Fidy opens with a stored session and the User does not load, state projects `UserUnavailable`:
  the app opens Inicio instead of the login, and Inicio can load the User later. A login whose
  User does not load stays at the login with its notice. A signup that
  created a User still shows its recovery code, and then the login without a notice.
- Retirement deletes the bearer and then replaces the Atom registry, so no session-bound state
  survives and nobody sees the new registry with the old bearer. A logout answered late retires only
  the session it started from, a paused Fidy does not open while the User logs out but asks again if the
  logout fails, and a `401` that arrives while the User logs out does not say that
  the session ended.
- `startedByLoginAtom` says that this run's session came from a login or signup, not from storage. It
  survives a pause and a renewal. The app lock offers unlock only then.

Headlessly, secure storage is in memory. The command catalog's `LoginApproval` approves pairings
through `login-approval.fixture.ts`; the owner never sees fixture names. On a device,
`secure-storage.adapter.ts` beside the seam uses `expo-secure-store` to keep the session in the
Keychain or Keystore, readable only while the device is unlocked.
