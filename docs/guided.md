# Guided accounts

A guided account belongs to one person, its **guardian**, and can reach nobody else. It
exists so that someone — a younger family member, say — can be on Weave from their phone
with exactly one conversation in it: their guardian. Everyone else on the server carries on
as normal and never learns the account exists.

## What the account can and cannot do

Enforced by the server, not by the app — the full desktop client signed in as a guided
account sees the same nothing.

| | Guardian | Anyone else |
|---|---|---|
| Direct messages, pictures, links | yes | no — opening a thread is refused as though they did not exist |
| Voice and video calls, watching a screen share | yes, in the DM's call room | no |
| Rooms, channels, the member list, the server's settings | — | never; the routes answer 404 and the socket frames are refused |

The account is invisible to everyone but its guardian: it is left out of `/api/users`,
`/api/users/:id` answers 404, and it never appears in a room's roster, in `joined`, or in a
`peer_*` frame. It joins the socket **standing nowhere** and only ever stands in its own DM
call rooms. Administrators see it in the admin console.

Every check lives in `src/core/guided/index.js` as an allowlist — HTTP routes, inbound
socket frames, outbound frames — so a route or module added later is refused to a guided
account until someone decides otherwise, rather than allowed until someone remembers.

## Making one

Admin console → **Guided accounts**: pick the guardian (by username), the new account's
username and display name. The console shows a **one-time setup link**, valid for seven days
and only once. Send it to the person's phone. A new link replaces any unused one; **Sign out
everywhere** ends every session the account has; **Delete** removes it.

There is no password. The account is signed in only through a setup link.

## The phone app

The link opens the guided web app at `/sis/` (see `WEAVE_GUIDED_WEB_DIR` in
[configuration.md](configuration.md)). It is a Home Screen web app, so it is free and needs
no app store:

1. Open the link in Safari on the iPhone.
2. Share → **Add to Home Screen**. The page says so, and carries the code over.
3. Open it from the Home Screen. It signs itself in with the code, once.
4. Tap **Turn on notifications** when asked.

Notifications need iOS 16.4 or later and work only from the Home Screen app, not from a
Safari tab — that is Apple's rule. Messages and calls arrive as ordinary notifications
(see `message` and `ring` in [push.md](push.md)).

### What an iPhone cannot do

- **Share its screen.** Safari on iOS has no screen capture for web pages. Watching the
  guardian's screen works.
- **Ring full-screen.** A call arrives as a notification with sound; tapping it opens the
  app straight onto Answer.

### The phrase

The app opens on blank parchment and unlocks when the phrase is spoken or typed; "Mischief
managed" closes it again. It stays open for ten minutes in the background. Opening the app
from a call notification skips the phrase, so a call can be answered in time. This is a
flourish, not security: what keeps the account to one person is the server.
