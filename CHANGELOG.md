# Changelog

All notable changes to Weave Server are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

Write entries for the people running and using Weave, not only for developers. (An earlier
version of this note said the server serves these to clients through `GET /api/changelog`;
no such route was ever built, and the client now shows its own release notes instead.)

## [Unreleased]

## [0.1.50] - 2027-01-01

### Added
- **Snowballs.** People using a theme with snowballs in it, such as Winter, can throw one at
  somebody's screen with `/snowball @name`. It is a new module, **Snowballs**, on by default.
  The server passes each throw on and keeps nothing. It does not know what theme anybody has:
  the person's own app decides whether to show it. Nobody can throw more than one every few
  seconds, and nobody can be hit more often than that either.
- **Themes can ask for a snow globe** behind the conversation in place of the strands, and for
  the snowball and for frost while somebody is away. See `scene` and `effects` in `docs/skinning.md`.

### Changed
- **The browser version can run the client's stronger noise suppression.** Its page policy now
  allows WebAssembly, which is what that is made of. Nothing else is loosened. On an older
  server the browser version still works and uses the lighter suppression.

## [0.1.49] - 2026-12-21

### Added
- **Two more parts for skins.** `bubble`, the bubbles drifting over the chat, which also say
  which way they are drifting, and `badge`, the unread counts. A skin may now hide either.
  See `docs/skinning.md`; the clients that draw them are Weave Client 0.1.84 and the Android
  app 1.1.5.

## [0.1.48] - 2026-12-20

### Fixed
- **0.1.47 would not start once installed.** The installer skipped every folder named
  `data` anywhere in the release, meant only for the builder's own database folder. One of
  the libraries the themes feature added keeps files it needs in such a folder, so the
  server stopped at startup with `Cannot find module '../data/patch.json'`. If you
  installed 0.1.47, install 0.1.48 over it: your data and settings are kept.

## [0.1.47] - 2026-12-20

### Added
- **Themes and skins.** Administrators can upload theme packs (`.weaveskin` files) under
  **Settings → Admin → Themes**, remove them, and pick one as the server's default. A pack can
  recolour Weave, or go further in the spirit of a classic Winamp skin: move whole areas of
  the window, leave some out, reshape controls with its own images, icons and fonts, and run
  small sandboxed widget scripts. Everybody signed in can download them; the default is
  downloaded and applied automatically by devices that have not chosen a theme of their own.
  Removing a pack removes it for everyone, and anybody using it goes back to the default.
  Every pack is taken apart and checked on upload: nothing in it can load from the internet,
  and nothing can hide the mute, leave, settings, share or camera buttons. On by default
  (`themes` module). How to make one: [docs/skinning.md](docs/skinning.md); two examples, a
  light theme and a Winamp-style skin, are in `docs/themes/`, with `scripts/pack-skin.mjs` to
  check and pack your own.

## [0.1.46] - 2026-12-20

### Added
- **Text chat in private rooms, without a record.** An administrator can now allow it under
  **Settings → core → Allow unsaved text chat in private rooms**. Messages, typing and
  `/roll` reach the room's members and nobody else, and nothing said is written to the
  database: there is no history to scroll back to, for anybody. Off by default, so private
  rooms stay voice-only until you decide otherwise. A picture sent in one is an ordinary
  upload and is deleted with the rest, after your upload retention period.
- **Who is online, before signing in.** **Settings → core → Show who is online before
  sign-in** lets a sign-in page list the display names and pictures of people who are
  connected (`GET /api/online`). Off by default, because it names people to anybody who can
  open the page. Usernames, rooms and guided accounts are never included.
- **A new secret phrase whenever you want one.** It can be set while resetting a password
  (`newRecoveryPhrase` on `POST /api/auth/recover`), or from inside an account with the
  current password (`PUT /api/me/recovery-phrase`).

## [0.1.45] - 2026-12-19

### Added
- **Weave in a browser.** The server now serves the web client at `/`: the same rooms,
  voice, video, screen sharing and messages as the desktop app, with nothing to install.
  Releases built with `--web` carry it; `WEAVE_WEB_DIR` points at another copy.
- **Invites open in a browser.** Where there is a web client, the invite page offers
  **Continue in your browser** and fills the code in.

## [0.1.44] - 2026-12-14

### Added
- **Guided accounts.** An account that belongs to one person, its guardian, and can reach
  nobody else: direct messages, pictures, links, voice and video calls with the guardian,
  and watching the guardian's screen share. Nothing else — no rooms, no member list, no
  server. It is invisible to everyone except its guardian (and administrators). Made in the
  admin console under **Guided accounts**, which gives a one-time setup link instead of a
  password. Enforced by the server as allowlists on every route and socket frame, so a
  feature added later is closed to a guided account by default. Needs migration
  `013_guided`, which runs on start. See `docs/guided.md`.
- **The guided phone app** is served at `/sis/` when `WEAVE_GUIDED_WEB_DIR` points at its
  build. A free Home Screen web app for iPhone; no app store.
- **Messages reach a closed phone.** A direct message is now pushed to the recipient's
  registered devices as a `message` push, so it shows as a notification when the app is
  closed. One per conversation at a time: a burst arrives as the latest message.
- **A call that is already ringing rings a newly opened app.** Tapping a call notification
  opens the app on the ring instead of into silence.

### Fixed
- **A screen share with no sound could not be watched.** Asking for a share's picture and
  its sound at once, the refusal of the missing sound was taken as the answer about the
  picture, and the picture that followed was dropped. Refusals of `consume` now name the
  stream they refuse (`detail: { for, cid, slot }`), and clients match them to the right
  request.

## [0.1.43] - 2026-11-17

### Added
- **Calls ring a phone whose app is closed** (advertised as `push.webpush`). The server now
  speaks Web Push, so the Weave app can register its phone through a UnifiedPush distributor
  such as ntfy and be rung while it is asleep. `GET /api/push/key` gives the server's
  public key, and `PUT` / `DELETE /api/push/subscription` add or remove the signed-in
  device. A device is registered to its session, so signing out — or being signed out from
  another device, or by an administrator — stops it ringing straight away. Ring messages are
  encrypted for the device; the distributor cannot read who is calling. The server needs to
  reach the distributor over HTTPS; on a public server, endpoints on private or loopback
  addresses are refused. Needs migration `012_push`, which runs on start and makes the
  server's push key once.
- **A registered phone stays signed in.** Sessions still lapse after 12 idle hours, except
  for a device registered for push, which gets 30 idle days: otherwise a phone left closed
  overnight would be signed out and silently stop ringing. Unregistering, or the
  distributor dropping the device, puts it back on 12 hours.
- **Missed calls.** A DM call that nobody answered, or that the caller hung up while it rang,
  now reaches the other person's phone as a missed call they can call back from.
- **Huddles ring their members.** The first person into an empty private room rings its other
  members, on every device, including phones with the app closed. Coming in answers it, and a
  member can decline it. If the person who started it leaves while still alone, the ring
  stops, and whoever did not answer gets a missed call. Rooms ring at most once every five
  minutes; Settings → Private rooms has **Ring members when a huddle starts** (`ringMembers`)
  and **Ring a huddle at most once every (minutes)** (`ringCooldownMinutes`, up to 120).
  Advertised as `channels.private.ring`; the module is now 1.1.0.
- **Declining without the app open.** `POST /api/dm/threads/:id/call/decline` and
  `POST /api/private-channels/:id/ring/decline`, each with `{ callId }`, decline a ring over
  plain HTTP, for a phone answering a notification. Both answer `{ ok: true, ended }` and may
  be repeated.
- Every call now has an id (advertised as `dm.calls.ids`; the module is now 1.1.0):
  `dm:ring` carries `callId` and `expiresAt`, and `dm:call_live` and `dm:call_ended` carry
  `callId`. `dm:accept` and `dm:decline` accept an optional `callId`, so an answer to an old
  ring cannot end a newer call.

### Fixed
- **Hanging up while it rang left the other person ringing.** A caller who left during the
  ring did not end the call, so the other side rang on for up to 45 seconds and answering put
  them in an empty room. It now ends at once, as `cancelled`. A caller sending `dm:decline`
  is a cancel too, rather than reading as the other side declining.
- A caller's second device joining a call that is still ringing no longer counts as the call
  being answered.

### Security
- The admin table browser hides the server's push signing key, and treats a push
  subscription's endpoint and keys like session tokens.

## [0.1.42] - 2026-11-15

### Added
- **Profile banners** (advertised as `profile.banner`). A person can set a wide picture behind
  their name on their profile card: `POST /api/me/banner` with the image bytes, and
  `DELETE /api/me/banner` to remove it. It is checked and stored exactly like a profile
  picture — by what the bytes are, under a fresh id in the avatars folder, served by
  `GET /api/avatars/:id`, 2 MB at most — and a change reaches everybody in
  `peer_profile_changed`, which now carries `banner`. Replacing or removing a banner never
  touches the profile picture, or the other way round. Needs migration `011_banner`, which
  runs on start.
- **More on a profile.** `GET /api/users/:id` now also returns `banner`, `createdAt` (for
  "joined …") and `isAdmin` (for the Admin badge), so the client can show somebody else's
  profile card the way it shows your own. `GET /api/users` carries `banner`. Nothing else
  about an account is exposed: no last-seen time, no tester flag.

## [0.1.41] - 2026-11-14

### Changed
- **Testers can server-mute** (`serverMute`, advertised as `moderation.tester-mute`). A tester
  may mute members and other testers for a set time, never administrators and never until
  lifted, and may lift only mutes they placed. A tester cannot mute over somebody else's mute
  either, since that would replace it. Refusals use the new code `not_permitted`. Kick and
  move stay administrator-only. Granting or removing Tester applies to a connected
  tester straight away, as admin already does.

### Removed
- **What was left of the stream Good/Bad rating.** `/api/diagnostics` no longer gives
  signed-in reporters a separate, higher limit: every report is held to the per-address
  limit (**Reports accepted per address per hour**, default 6), and the **Reports accepted
  per signed-in account per hour** setting is gone. Reports no longer carry a snapshot of
  the server's load. A tester on an older client who still clicks Good or Bad is stored as
  an ordinary report until they update, and ages out like any other.

## [0.1.40] - 2026-11-14

### Security
- **Removing administrator access takes effect at once.** The WebSocket gate for moving,
  server-muting and kicking read the flag a connection had when it joined, so somebody
  demoted while signed in kept those powers until they reconnected. It now asks the
  database on every such request, which also catches changes made from the command line.
- **`weave admin-reset --user` no longer promotes.** It reset the password AND made the
  account an administrator, and `docs/operations.md` offered it as the way to reset anyone's
  password. It now keeps administrator access only for an account that already had it. If
  you have reset a member's password this way, list the administrators with
  `weave admin-reset` and remove the ones that should not be there in Settings → Members.
- **A server mute cannot be lifted with `pauseProducer`.** That message resumed whatever it
  was asked to, so a modified client could unmute itself. A forced mute now outranks it, as
  it already did for `setMute`.

### Changed
- **Server mutes as short as 30 seconds** (`serverMute` with `minutes: 0.5`). The floor was
  one minute. Expired mutes are now lifted within about 5 seconds rather than 30, so a short
  mute ends close to when it should. The audit log reads `30s` rather than `0.5m`.
- **An administrator aimed at another administrator is refused with `target_is_admin`**,
  not `forbidden`. Clients treat `forbidden` as the end of their session, so a refused
  mute or kick of a colleague quietly cost the administrator their own connection.

## [0.1.39] - 2026-11-04

### Changed
- **One voice per person.** Somebody signed in on two devices used to be in the room on
  both — two microphones the room heard at once, each with its own mute. Now the device
  that most recently chose to be somewhere is the one heard. Opening the app or signing in
  with "Drop me straight in" takes voice to that device, into the room the person is
  already in (a call included), and picking a room or answering a call does too. The
  other devices stay signed in, standing in no room, and are told why (`left` with reason
  `elsewhere`), so a client can offer to bring voice back. An automatic reconnect does not
  take voice from the device that has it (`join` with `reconnect: true`; such a join
  arrives nowhere, with `joined.elsewhere`). An administrator's move takes the person once:
  the device they are heard on.

## [0.1.38] - 2026-10-22

### Changed
- **The console's Bubbles screen says where bubbles are.** It still read "Not ported from the
  previous server yet" after 0.1.37 shipped them. Bubbles are made and managed in the Weave app
  (0.1.71 or later) under Settings → Admin → Bubbles, and the screen now says so; their
  settings — how many float, how often they rotate — are under Settings in this console.
  `weave placeholders` marks it the same way. No other change; a 0.1.37 server works with the
  new app.

## [0.1.37] - 2026-10-22

### Added
- **Bubbles are back.** The previous server's favourite: an administrator makes a bubble — a
  photo and a name — and a few at a time drift over everybody's chat, each with a small
  conversation of its own that belongs to no channel. A random handful (sometimes none) is
  chosen every twenty minutes; how many and how often are settings. Bubble messages are kept
  for ever unless a retention period is set. On by default, as the `bubbles` module;
  switching it off removes it cleanly. Clients that do not know about bubbles ignore them.

- **A birthday.** An administrator names a person and a sound from the library, and that
  person's room hears it a few seconds after they arrive — once per sign-in, including them.
  Part of the `sounds` module (`GET`/`PUT /api/sounds/birthday`).

- **Choosing somebody's sounds for them.** Administrators can set anybody's join and leave
  sounds (`GET /api/sounds/users`, `PUT /api/sounds/users/:id`) — the previous server's
  Configurations screen. It is the same choice the person can make themselves, so whoever
  chose last wins.

- **Every restriction in force, in one list.** `GET /api/admin/moderation` lists the server
  mutes and kick cooldowns in force, with who applied them and when they end, so a mute can
  be seen and lifted without finding the person in a room first.

### Changed
- **A slash command lands in the channel it was typed in.** `/roll` typed while reading a
  text channel from a voice room used to announce itself in the voice room. A client now
  names the channel, which must accept text, and the result names it back. Older clients,
  which name nothing, are answered as before. Somebody standing in no room at all is refused
  rather than heard by every other roomless reader.

- One check for what a message attachment may be, shared by text chat, direct messages and
  bubbles, rather than a copy in each.

## [0.1.36] - 2026-10-13

### Fixed
- **A dropped connection no longer ends your screen share.** When the connection to the
  server dropped — even for a second — the server forgot you at once: your share stopped for
  everyone watching it, the room heard you leave and come back, and you had to pick your
  window again. Your audio and video never needed that; they travel separately from the
  connection that dropped. The server now holds your place for a minute, and when the app
  reconnects inside it you simply carry on, with nothing rebuilt and nothing announced.
  Leaving on purpose, quitting the app, a kick or a signed-out session still take effect at
  once.

- **Quieter, more truthful logs around reconnections.** A reconnection used to be followed,
  exactly thirty seconds later, by a "WebSocket closed (1006)" line that looked like a second
  disconnect; it was only the abandoned connection being cleaned up, and now goes within two
  seconds and is marked `superseded`. Losing a connection, coming back and leaving each have
  a line of their own: `peer.detached`, `peer.resumed` (with how long it took) and
  `peer.left` (with why).

## [0.1.33] - 2026-09-12

### Changed
- **Screen shares can go higher.** The app now offers a High tier at 1440p and a Source tier
  at your screen's own resolution, each budgeting 8 Mb/s for the picture. Two things on the
  server stood in their way, and both have moved.

  The ceiling on what one person may send — `WEAVE_MAX_INCOMING_BITRATE` — is now **16 Mb/s**
  by default, up from 8. It covers everything that person sends at once, so at 8 a High share
  was squeezed below its own budget as soon as their microphone and the share's sound were
  counted too, and further with a webcam on.

  And H.264 is now advertised at level 5.2, where it was 4.2. Level 4.2 stops at exactly
  1080p; 5.2 reaches a 4K screen at 60 frames a second. The profile is unchanged, so every
  browser that could connect before still can.

  **If you host on a home connection, read this:** everyone watching a share receives about
  its bitrate from your server, so three people watching one High share is roughly 24 Mb/s of
  upload. Setting `WEAVE_MAX_INCOMING_BITRATE` back to `8000000` restores the old behaviour.

## [0.1.32] - 2026-09-12

### Fixed
- **Changing your password to one that is too short pointed at the wrong box.** The
  validator behind it is shared with registration, where the field really is named
  `password`; this screen's own field is `newPassword`, and the error was naming the
  wrong one.

## [0.1.31] - 2026-09-11

### Added
- **People can change their own password and security question.** Until now the server could
  only do either on somebody's behalf: an administrator resetting an account, or the
  forgotten-password flow on the sign-in screen. Neither is what somebody means when they
  simply want a new password, and going through recovery signs you out everywhere and records
  the account as one that needed rescuing.

  Changing a password asks for the current one first — an open session is not proof of
  anything, since the whole point of the screen is the moment somebody walks away from one —
  and guesses at it are rate-limited the way guesses at the sign-in screen always were.

- **A bug report can carry what somebody actually said.** The diagnostics endpoint has
  received update logs and stream-quality notes since it was written; it now takes a
  description alongside them, and accepts a report that has one even with no log attached —
  a browser has no log file to offer, and the description is the part that matters.

- **A bug report arrives with the server's own log attached.** The last few hundred lines, as
  of the moment it lands, alongside the load stamp the endpoint already recorded. An
  administrator then reads one file instead of correlating somebody's account of a moment
  against the server log by timestamp. Bug reports only: an update failure has nothing to do
  with the server, and stream reports arrive far too often to each carry one. The number of
  lines is a setting, and zero switches it off.

- **Reports can be read without a shell.** New administrator routes list the stored reports,
  open one whole, and delete one — over the same folder of files the module already wrote,
  rather than a second copy of them in a table.

- **An account can see its own signed-in devices, and end any one of them.** Sessions have
  always been recorded with enough detail to list; what was missing was a way to name one.
  The table is keyed by the token's hash, which this server treats as the secret it is a hash
  of, so **this needed a migration**: every session now carries an opaque id that is nothing
  but an id. Existing sessions are given one too, since otherwise the devices signed in
  before the upgrade would be the ones nobody could sign out.

  Ending a session revokes it and closes any connection it was holding, so it stops at once
  rather than when that device next reconnects. A device can only ever end its own account's
  sessions: the account is part of the lookup, so somebody else's id matches nothing — the
  same answer as an id that never existed.

- **"Last active" is now true.** It was only written when a session passed half its life, so
  it could be six hours stale — useless for the one question the list exists to answer. It is
  refreshed as a session is used, at most once every few minutes, which is a handful of
  writes an hour per device rather than one per request.

- **Every session records what it signed in on.** Signing in and completing a forced reset
  already did; registering, recovering an account and first-run setup did not — which left
  the three ways of arriving on a brand-new device as the three that showed up unnamed.

- **Your other devices are signed out, and the one you used is not.** Every other session for
  the account is revoked and any live connection it holds is closed, so whoever knew the old
  password is gone. Those devices are not told an administrator did it, because one did not:
  they reconnect, find the session really is over, and are asked to sign in again.

## [0.1.30] - 2026-09-10

### Fixed
- **A client whose connection drops now keeps its place instead of arriving as somebody
  new.** Every connection was a separate person as far as the server was concerned, so a few
  seconds of bad network cost the room a join sound, a leave sound a minute later, and — for
  anyone sharing their screen — a stopped stream, because the returning client had to build
  its audio and video from nothing. A client can now claim back the connection it had: the
  same standing in the room, the same microphone and screen, and nothing announced to
  anyone, because nothing actually happened. Clients too old to ask for this are unaffected.

- **The connection it replaces goes at once.** An abandoned connection used to stand in the
  room for up to ninety seconds, until the heartbeat sweep noticed it had gone quiet — a
  second copy of somebody who was already back, holding audio nobody could reach and filling
  the log with warnings about a stream it would never receive.

- **Join and leave sounds no longer play for somebody who never left.** An account with two
  connections in the same room — a reconnection overlapping the one it replaced, or a phone
  beside a desktop — is announced once, on the way in and on the way out.

## [0.1.27] - 2026-09-01

### Changed
- **A signed-in tester is no longer rate-limited like an anonymous reporter.** A stream-quality
  report marks a MOMENT, not a whole stream, so even a slight lag is worth recording — and the
  six-per-hour cap that guards the anonymous endpoint would have thrown most of them away. A
  signed-in account now has its own generous per-account window; the strict per-address limit
  stays for posts with no token.

## [0.1.26] - 2026-09-01

### Fixed
- **You can no longer receive your own stream.** The server refused nothing when a peer asked
  to consume its own producer, so a streamer could end up subscribed to their own
  screen-audio — hearing their share played back, and, because that capture is the machine's
  whole output mix, feeding a loop that re-captured what it had just played. It is refused
  outright now, whatever a client asks for.

### Changed
- **A tester or administrator grant now reaches the account immediately.** Granting or
  removing a role tells that account's live sessions, so the controls it unlocks appear or
  vanish in place rather than waiting for the next sign-in.

## [0.1.25] - 2026-09-01

### Added
- **A "tester" flag, granted and revoked from user management.** It is an ordinary account
  with one thing switched on — the in-app stream-quality reporting controls — and it is kept
  separate from administrator on purpose, so you can hand someone the diagnostics without
  handing them the keys to the server. It defaults off for every existing account, so nothing
  changes for anyone until you grant it.

## [0.1.24] - 2026-09-01

### Added
- **A stream-quality report now arrives with the server's own load beside it.** When a
  client says a screen share looked bad, the hardest thing to tell from either end has
  always been whether the fault was the sender, the viewer, or the machine between them.
  The server now stamps each report it receives with its load at that instant — load per
  core, event-loop lag, memory — which is the one thing neither end of a call can measure
  about the box in the middle. The admin overview gains the same signal live: what the
  single media worker's core is actually doing, so a saturated media core stops being
  invisible until somebody complains.

## [0.1.23] - 2026-09-01

### Changed
- **Voice is carried at 96 kb/s now, rather than at whatever the browser picks.** Left to
  itself a browser settles around 32 kb/s, which is where Opus starts discarding the top
  octave of speech — most of what people mean by "muffled", and a good part of what they
  mean by "I can barely hear them".

  0.1.18 made this a switch and shipped it off, on purpose: four client releases in a row
  had tried to improve voice quality by reasoning about it and each made something worse,
  so an unproven number belonged behind something an operator could turn on and listen to
  rather than baked into a release. It is on now for a different reason than the one that
  turned it off. 96 kb/s is not a fresh guess — it is what the Weave web app has run on for
  months against the same kind of SFU and the same codec, and that is the client people
  point at when they say voice sounds better over there.

  None of this is less reversible than it was. `WEAVE_OPUS_BITRATE=64000` and a restart
  suits a thinner uplink, clearing it entirely hands the decision back to the browser, and
  either takes effect for everybody without a single client updating: the router's codec
  parameters are what configure a browser's encoder.

  The router still declares nothing else about anyone's encoder. Silence suppression and
  playback rate stay the client's own business, set per stream by whoever chose them,
  because a router parameter reaches people who never asked for it.

## [0.1.22] - 2026-08-31

### Security
- **An invite link could be made to point somewhere else.** The invite page builds a
  `weave://` link containing this server's address, and that address is where the person
  clicking it connects and types their password. It was taken from the `X-Forwarded-Host`
  header — which a proxy sets honestly, but which anybody able to reach the server directly
  can simply send themselves. The page would then look entirely correct and point at
  somewhere it should not, hosted by the very server the invitee had been told to trust.

  The header is no longer used. Where a server sits behind a proxy or a tunnel, set the new
  `WEAVE_PUBLIC_URL` to its outside address; otherwise the address comes from the visitor's
  own request, which is whatever they typed into their address bar and therefore cannot be
  chosen for them by somebody else.

  Anyone running behind a tunnel should set `WEAVE_PUBLIC_URL` — see
  `docs/configuration.md`. Without it, invite links still work, but they will say whatever
  hostname the visitor arrived on.

## [0.1.21] - 2026-08-31

### Changed
- **Being moved to the away room now depends on whether you are at your computer, not on
  whether you have been talking.** Until now the only thing this server could measure was
  silence on your microphone, which called somebody working quietly in another window
  "away" while they sat right there.

  The desktop app reports how long the keyboard and mouse have gone untouched — across
  every application, not just Weave — and that is used where it is available. Talking still
  counts too: whichever happened more recently is what the server goes by, because either
  one means somebody is there.

  Nothing changes for people using Weave in a browser. A web page cannot see input to other
  windows, so those clients say nothing and are judged on microphone silence exactly as
  before. This needs the desktop client at **0.1.49** or newer; against anything older the
  server simply carries on as it did.

- Someone watching a screen share in Weave is treated as present, however long they go
  without touching anything. A video playing in a different application still cannot be
  seen — to the operating system that looks the same as an empty chair — so a generous
  timeout remains the thing protecting you there.

- Having no working microphone no longer exempts you outright. It did because there was
  nothing to measure; where your keyboard can be seen, there now is.

- The away setting is called "Move after (minutes of inactivity)" rather than "minutes of
  silence", because that is now what it means.

## [0.1.20] - 2026-08-31

### Added
- **A profile picture.** Settings → My Profile has an upload button, and the picture you
  choose is cropped in a circular frame before it is sent — drag it to pick what sits
  inside the circle. It appears wherever you do: the room list, the bottom bar, every
  message you have sent.

  The cropping happens on your own machine and only the finished square is uploaded, so
  the picture stored is exactly the one you framed rather than a server's later guess at
  it. What arrives is checked by its own bytes, not by what it was called — a file that
  says it is a PNG and is not is refused.

- **A status you set yourself.** Online or Away, chosen behind your own name in the bottom
  bar rather than buried in settings. It is stored on your account, so it survives closing
  the app, and everybody else sees it on the dot beside your name.

  This is a separate thing from being moved to the away room. That happens on a timer when
  your microphone has been quiet, and it is about where you are; a status is about whether
  you want to be disturbed. Neither one overwrites the other any more — being moved for
  going quiet will not undo a status you chose on purpose.

### Changed
- The dot beside somebody's name in a room now means something. It used to say only
  "connected", which everybody listed under a room is by definition; it now carries what
  that person has said about themselves.

- Profile pictures are stored apart from message attachments, and are not affected by the
  uploads retention setting. An attachment can be cleaned up after a month; a face should
  not quietly disappear.

## [0.1.19] - 2026-08-31

### Added
- **Server mute.** An administrator can silence somebody, and unlike the mute button in
  your own bar, the person it is applied to cannot lift it. Pick five minutes, an hour, or
  until you lift it yourself. It is stored rather than remembered, so signing out and back
  in does not clear it, and it is applied to the account rather than to one connection —
  somebody signed in on two machines is muted on both. Your microphone button says who
  muted you and until when, rather than quietly doing nothing.

- **Kick.** Closes every connection an account holds and holds the door shut for a minute.
  The minute is the point: a client reconnects on its own and remembers the room it was in,
  so a kick that only cut the connection would have put the person back where they were
  about a second later. They return signed in and standing in no room.

- **An administrator can move somebody into a channel.** The ability had been in the server
  since signalling was written and no client had ever been able to ask for it. Drag a person
  in the sidebar onto a room.

### Fixed
- Moving somebody as an administrator now refuses the same things you are refused when you
  move yourself: into a text channel, which is a place you read rather than stand, and into
  a private room they are not a member of. It also moves every connection they hold rather
  than one, so nobody is left audible in the room they were moved out of.

- Administrative actions are written to the audit log. Until now nothing done over the live
  connection was recorded there — including moving somebody between rooms, which has been
  possible for as long as the server has existed.

## [0.1.18] - 2026-08-30

### Changed
- The server no longer tells your browser how to encode your voice. 0.1.17 declared a
  bitrate, a playback rate and a silence-suppression setting, and those declarations
  configure the encoder in every connected client — including ones that never asked. Four
  client releases in a row tried to improve voice quality and each made something worse,
  so this goes back to what shipped before any of it: the server declares error correction
  and nothing else, and leaves Opus to make its own decisions about bandwidth when a
  connection tightens.

- Raising the voice bitrate is still available and still worth having — without it browsers
  settle around 32 kb/s, where speech starts losing its top octave. It is now `WEAVE_OPUS_BITRATE`,
  unset by default. Set it, restart, and listen; unset it again if it sounds wrong. It takes
  effect for every client without anybody updating anything, because the router's codec
  parameters are what configure a browser's encoder.

## [0.1.17] - 2026-08-28

### Fixed
- Moving between channels served by different SFU workers silently stranded a peer's media.
  A transport belongs to the router that created it, so the peer arrived in the new room
  still apparently producing, on a router with nobody on it — unable to be heard, unable to
  hear, and with no error raised anywhere. The move now closes the peer's transports and
  producers when the worker changes and sets `mediaReset` on the `moved` frame so the client
  rebuilds. No effect on a single-worker server, which is the default.
- Voice was being encoded at roughly a third of the bitrate it should have been. Nothing
  told Opus what to aim for, so browsers fell back to about 32 kb/s — the point where speech
  starts losing its top octave, which is most of what people meant by "muffled". The router
  now states 64 kb/s, matching a default Discord voice channel, and `WEAVE_OPUS_BITRATE`
  raises it. This reaches clients that are too old to ask for it: the figure the server
  publishes is what configures the browser's encoder.
- A screen share could not be watched at the resolution it offered. The server advertised
  H.264 at a level that tops out at 1280x720, while the client offered 1080p30, 1080p60 and
  full-resolution shares — so three of the four settings exceeded the level being published.
- Sharing your screen in a channel with voice switched off still carried your system audio.
  Screen audio belongs to the share, and now follows the same permission the share does.
- A malformed `produce` message closed the producer the sender already had. The replacement
  path ran before the new stream was ever validated, so a bad frame cost someone their live
  microphone instead of costing them an error.
- A transport whose DTLS handshake failed was left open and occupying its slot. Only a
  clean close was handled, so the peer went on holding a connection that carried nothing.
- When a transport died, the producers and consumers on it were forgotten silently. Other
  people's rosters kept listing streams that no longer existed, and a listener whose
  consumers were dropped had no way to learn of it — which left them permanently unable to
  hear one particular person until they reconnected.
- `WEAVE_LOCAL_ANNOUNCED_ADDRESS` was documented but read by nothing, so operators whose
  machine also runs Docker or a VPN had no way to correct a wrong guess, and clients on the
  same network were sent the long way round through the router.

### Added
- VP9 is now offered alongside H.264 and VP8. It is markedly better on screen text, and it
  carries several quality layers in one stream, so one viewer on a poor connection no
  longer drags a share down for everyone. H.264 is still offered first, so nothing changes
  for existing clients.
- ICE can be restarted in place. A connection whose network path dies — a router changing
  its mind about your address, a laptop moving between networks — used to be repairable
  only by tearing down the whole media path and rebuilding it. It is now repaired while
  every stream on it stays where it is. Advertised as `media.ice-restart`.
- Media quality is now measured. Poor reception is reported by name in the log, and the
  admin overview carries a rollup, so a bad call can be diagnosed rather than guessed at.
  `WEAVE_SFU_LOG_LEVEL` turns on the bandwidth and per-stream detail behind it.
- `WEAVE_MAX_INCOMING_BITRATE` and `WEAVE_MAX_OUTGOING_BITRATE` cap what one participant
  may send this server and what it sends back, for hosts on a thin domestic uplink.

### Added
- Initial modular server: core (config, logging, migrations, HTTP, WebSocket, auth,
  users, channels, peers, SFU, settings, admin) with features loaded as removable modules.
