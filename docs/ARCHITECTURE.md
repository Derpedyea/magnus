# Magnus — architecture

Self-hosted mail for a few people on their own domains, running entirely on
Cloudflare: Email Routing for inbound, Email Sending for outbound, Workers + Durable Objects + D1 + R2 +
Queues for everything in between, and a web client served from Workers.

## 1. What the platform gives us (and doesn't)

Verified against the Email Service docs (Sept 2026). These facts shape every decision below.

| | Inbound (Email Routing) | Outbound (Email Sending) |
| --- | --- | --- |
| Entry point | MX → Cloudflare → `email()` handler of a Worker | `send_email` binding (`env.EMAIL.send`) / REST / SMTP (`smtp.mx.cloudflare.net:465`) |
| Size limit | 25 MiB per message | **5 MiB** per message incl. attachments, 32 attachments, 50 recipients |
| Auth | SPF/DKIM/DMARC/ARC checked upstream. DMARC-policy failures and RBL-listed IPs are rejected before our code runs | SPF/DKIM/DMARC records auto-created on `cf-bounce.<domain>` + `_dmarc` |
| Invocation | Once per envelope recipient (`message.to` is one address). Catch-all rules exist for the apex only. `+tag` subaddressing falls back to the base rule | — |
| Headers | Full raw MIME available (`message.raw`, single-use stream) | **Message-ID is platform-assigned** (returned as `messageId`). `In-Reply-To`/`References` allowed, 2,048 B per value |
| Status | — | Event subscriptions → Queue: `delivered`, `deferred`, `bounced`, `failed`, `rejected`, `complained` |
| Price | Free (Worker CPU billed normally) | Workers Paid: 3,000/month included, then $0.35 / 1,000 |

Constraints worth being honest about:

- **Web client only, by choice.** Cloudflare doesn't host mailboxes, so there's no IMAP/POP out of the box.
  Running our own IMAP server became possible in August 2026 (private beta: Workers `connect(socket)` behind a
  Spectrum app), but for a handful of users it isn't worth the protocol work. Phones use the web app
  installed to the home screen, with push notifications. See the roadmap.
- **"Transactional" positioning.** Cloudflare describes Email Sending as transactional and forbids marketing and
  bulk mail. One person writing to other people isn't bulk, but don't use this system for newsletters or
  mass mail. That could put the account's sending reputation at risk.
- **We can't choose Message-IDs.** The ID Cloudflare assigns is stored and registered for threading
  (see §5.5).

## 2. Topology

```
                    ┌─────────────────────── Cloudflare ─────────────────────────────────────────────┐
  Internet MTAs     │                                                                                │
  ── SMTP :25 ──▶  Email Routing (catch-all *@domain) ──▶ email() ──▶ R2 raw/…/<ulid>.eml            │
                    │                                        │                                       │
                    │                                        └──▶ Queue magnus-inbound ──┐           │
                    │                                                                    ▼           │
                    │   D1 magnus-directory ◀───────────────────────────────────── queue(): parse    │
                    │   (people, domains,                                    (postal-mime) │ ──▶ R2   │
                    │    addresses, settings)                                              │ RPC      │
                    │          ▲                                                           ▼          │
  Browser ─ HTTPS ──────────▶ fetch(): React app + Hono API ──── RPC ────▶ Mailbox DO (1 per mailbox) │
  (*.workers.dev    │         /api/* (mail, setup, admin,         ◀─ WS ── SQLite: threads, labels,   │
   or your domain)  │         Better Auth)                                 FTS5, outbox, deliveries ──── alarm ──▶ Email Sending
                    │                                                                  ▲                 │
                    │   Email Sending events ──▶ Queue magnus-email-events ──▶ queue() ─┘                │
                    └────────────────────────────────────────────────────────────────────────────────┘
```

**One Worker**, `magnus`, with four entry points:

| Entry | Code | Role |
| --- | --- | --- |
| `email()` | `worker/mail/inbound.ts` | SMTP-time accept/reject, raw capture to R2, enqueue |
| `queue()` | `worker/mail/` | Parse inbound mail into its mailbox; apply delivery events. Messages are told apart by shape, since queues can be renamed at deploy |
| `fetch()` | `worker/api.ts`, `worker/links.ts`, `worker/mta-sts.ts`, `src/` | The React app (static assets), `/api/*` (mail, `/setup`, `/admin`, Better Auth), `/f/*` downloads for files sent as links, and each domain's MTA-STS policy |
| `Mailbox` | `worker/mailbox/` | The Durable Object class that owns all mail data and the outbox |
| `ProtonImport` | `worker/proton-import.ts`, `container/proton-export/` | A Durable Object per mailbox with a container, for importing from Proton (§4.7) |

Why one Worker: it's what the Deploy to Cloudflare button can install in one click, it deploys as a unit, and
local development is a single `vite dev`. The earlier design split inbound, storage, and web into three Workers
so a broken web deploy couldn't stop mail. The trade is accepted because the entry points share no
module-level state that can fail at import, and Workers keeps previous versions for instant rollback.

`shared/` holds what the browser and the Worker both use: DTOs, queue payloads, the R2 key layout, threading
and address utilities, and zod schemas (a separate `#shared/schemas` entry, so the mail path doesn't bundle zod).
The Worker types its Durable Object stubs from the `Mailbox` class itself.

### Resources and migrations

`wrangler.jsonc` names every resource but gives no IDs, so the first deploy (from the button or `wrangler
deploy`) creates them. D1 migrations (`migrations/*.sql`) are applied by the Worker the first time each instance
touches D1 (`worker/migrate.ts`), recorded in wrangler's own `d1_migrations` table, so a deploy never needs a
separate migration step. The Mailbox schema migrates itself the same way, per object.

## 3. Storage

Each store holds one kind of data:

| Store | Holds | Why this store |
| --- | --- | --- |
| **D1 `magnus-directory`** | people and sessions (Better Auth), domains, mailboxes, memberships, addresses, address→mailbox routes, sender blocks, install settings | Small, global, read on every inbound message and every API call |
| **Durable Object `Mailbox`** (SQLite, one per mailbox) | threads, messages, labels, attachment metadata, Message-ID→thread index, FTS5 index, outbox, per-recipient delivery state | Strongly consistent per-mailbox transactions, a natural isolation boundary, alarms for scheduled send, hibernatable WebSockets for live push, 10 GB each |
| **Durable Object `Vault`** (one instance) | the key to the saved Cloudflare token | Its storage can only be read from outside with edit access to this Worker, which could read any secret anyway. D1 and R2 can be read with much narrower tokens |
| **R2 `magnus-mail`** | raw `.eml`, HTML bodies, attachments, composer uploads | Blobs. Cheap, no egress fees |
| **Queues** | `magnus-inbound`, `magnus-email-events` | Durable hand-off with retries. Parsing never blocks the SMTP session |

### D1 directory (`migrations/0001_init.sql`)

```
auth_users(id, name, email, role, banned, …)                  ← Better Auth + admin plugin; email = where codes go
auth_sessions, auth_accounts, auth_verifications, …          ← Better Auth's own
auth_passkeys(userId, credentialID, publicKey, counter, …)    ← passkey plugin; one row per passkey, gone with its person
settings(key, value)                                         ← install (account, Worker name), session secret, saved Cloudflare token (encrypted)
domains(name, zone_id, receiving, sending, catch_all_mailbox_id)
mailboxes(id, name)                                          ← id = Durable Object name
mailbox_members(mailbox_id, user_id, role)                   ← user_id → auth_users; everyone gets their own
addresses(address, domain, display_name, enabled)            ← normalized, no +tag
address_routes(address, mailbox_id, can_send)                ← >1 row = group alias (e.g. family@)
sender_blocks(pattern)                                       ← 'x@y.com' or '*@y.com', matched against the envelope sender and From header at SMTP time
signatures(user_id, address, text, markdown)                 ← per person and address they send as; the composer adds it. markdown = 0: plain text from before, escaped on read
push_subscriptions(endpoint, session_id, p256dh, auth, origin) ← a browser to notify, one per session, gone with it (§4.6)
```

### Mailbox DO schema (`worker/mailbox/schema.ts`)

`threads`, `messages`, `message_labels`, `labels`, `message_addresses`, `attachments`, `thread_refs`, `outbox`, `deliveries`,
`contacts`, `sends` (every id Email Sending gave a message), `messages_fts` (FTS5, porter + unicode61), `rules` (the
mailbox's rules, in order of `position`, each a `RuleInput` as JSON), and `rule_runs` (which rules filed a message, named
as they were then, with the model's reason for an AI condition; deleted with the message by its foreign key). Messages
keep up to 60 of their headers in `headers_json` (names in lower case, values cut to 500 characters, trace and
signature headers left out), so a rule can be tried on mail already here; mail from before has none. Migrations are an append-only array applied in `blockConcurrencyWhile`.

Labels follow the Gmail model: they live on messages, and a thread appears in a view if any of its messages
has the label. System labels are `inbox`, `sent`, `outbox`, `spam`, `trash`, `starred`, `screener`. "Archive" means
removing `inbox`, and "All mail" is a pseudo-view. `+tag` subaddresses become labels automatically
(`me+receipts@…` → `receipts`). A tag that names a view gets a suffix, so it can't file mail there
(`me+spam@…` → `spam-tag`, not Spam).

Each of the person's own labels has a row in `labels`: its name, color, position, and the label it sits inside (three
deep at most). Mail names a label by its key, which never changes, so renaming or moving a label rewrites no mail, and
a `+tag` keeps filing under the label it named. A label's view and count include the mail of the labels inside it.
Labels belong to a mailbox, so everyone sharing one sees the same labels. The app shows the labels of all of a person's
mailboxes as one list, merged by key, and a label goes into another mailbox when mail there first gets it.

### Mailboxes vs. addresses

A **mailbox** is an access boundary (who can read it), not a domain. One person's `me@` on every domain belongs
in one mailbox; a shared `family@` can be its own mailbox with several members. **Addresses** are how you slice
the mail: `message_addresses` records which of our addresses each message was delivered to (+tag stripped) or
sent from. List, search, and count reads take an optional address filter.

`GET /api/threads`, `/api/search`, and `/api/counts` span every mailbox the user belongs to. The API fans
out to each Mailbox DO and merges the results (`shared/scope.ts`); `?in=a@x,b@y` narrows the view
to some addresses. Lists and search both run newest first (ties broken by thread id) and come 50 threads at a
time: each page's `next` goes back as `?cursor=` and resumes every mailbox just past the last thread shown.
Reads and writes on a single thread stay under `/api/mailboxes/:id/…`.

`GET /api/contacts` fans out the same way. Each mailbox's `contacts` table remembers who it has written to
(counted on send) and heard from (on ingest, spam aside), and the API merges them into one list of up to a
thousand, people written to first (`shared/contacts.ts`). The composer fetches it once and matches what's typed
locally, so suggestions need no round trip.

### R2 layout (`shared/keys.ts`)

```
raw/2026/09/26/<ingestId>.eml          raw inbound, shared across fan-out, kept while a mailbox has it or lists it under Failed (source of truth)
held/<ingestId>.eml                    mail held for an address not added yet (§4.1); once delivered, its original as raw/ is
m/<mailboxId>/<messageId>/body.html     HTML body (served through the sanitizer)
m/<mailboxId>/<messageId>/att/<attId>   attachments (inbound, and outbound once the outbox picks them up)
m/<mailboxId>/<messageId>/original.eml  the original of mail imported from another provider (§4.7), this mailbox's alone
m/<mailboxId>/draft-files/<userId>/<uuid> account-owned draft sources; conflict copies can share one source
uploads/<mailboxId>/<uuid>              composer uploads; a lifecycle rule (DEPLOY.md) can reap abandoned ones
```

Everything a mailbox owns sits under `m/<mailboxId>/`, so deleting a mailbox (when an admin deletes its archived person
for good: `worker/removals.ts`) is a prefix delete. Its
originals under `raw/` go too, unless another mailbox holds that message or is still due it from the queue. The raw archive
means any parsing bug can be fixed by re-queuing `InboundJob`s. Ingest is idempotent.

Every `m/` object is referenced by a row (`messages.html_key`, `attachments.r2_key`) or waits in the Mailbox's `trash`.
It's deleted only through `trash`, which keeps a key another row still has and retries until R2 deletes it; deleting a
whole mailbox is the one exception. Code that writes or drops `m/` objects keeps to this.

## 4. Flows

### 4.1 Inbound

1. A remote MTA delivers to Cloudflare MX. Email Routing enforces the size limit, DMARC policy, and RBLs, then
   invokes the Worker's `email()` once per recipient.
2. `resolveRecipient()` makes one D1 batch covering the exact address, the domain catch-all, and sender blocks.
   Unknown recipients get `setReject("5.1.1 …")` **during the SMTP session**, so we never send backscatter.
   The exception is a domain's first 30 days of receiving here (`domains.receiving_since`, set as its `receiving` flag
   turns on): mail to an address it doesn't have at all (not one turned off) is accepted and held, the original under
   `held/` and a row in `held_mail`, so moving a domain before adding every address loses nothing (`worker/held.ts`).
   Adding the address queues it to its mailboxes as ordinary `InboundJob`s; an admin can instead deliver it to any
   mailbox or discard it. The hourly cron delivers any whose address was added without that, then deletes the rest
   once the window ends. An admin can also start a fresh 30 days (Hold under Unknown addresses) or end it early
   (Reject). Senders hear nothing either way, so this adds no backscatter. 1,000 held messages per domain
   is the most it keeps; past that, mail is rejected as before.
   A block matches the envelope sender or any address in the From header: bulk mail carries its sending service's
   bounce address on the envelope, and the header is what the app shows. Admins block from a message
   (the sender or their whole domain) or from Admin › Blocked senders.
3. The raw bytes are buffered once and written to R2. Then one `InboundJob` per target mailbox is enqueued
   (group aliases fan out here). Returning ends the SMTP transaction. If R2 or the queue fails, the handler
   throws instead of returning. Email Routing then answers `421 4.3.0` and the sender retries later, so the
   message is neither silently accepted nor bounced (§7 #4).
4. `queue()` first checks the target mailbox is still in the directory: one deleted since (its person deleted for good,
   or a failed add undone) gets nothing, and its original goes once no mailbox it was queued for is left. Then it
   parses with postal-mime, writes the HTML and attachments to R2, extracts the `Authentication-Results`
   verdicts, works out who the sender verifiably is (§5.6), checks the AI conditions of the mailbox's rules (§5.6,
   Rules), and calls `Mailbox.ingest()`. Only the verdicts
   Email Routing stamped count: its `mx.cloudflare.net` header above its `X-CF-SpamH-Score`, since everything
   below that came from the sender. SPF is the envelope sender's result, not the HELO name's. If the mailbox was
   deleted while that ran, it's cleared again (`destroy()`), in case its deletion got there first. A batch parses
   its messages together up to 25 MiB of them; a bigger one waits to go alone, since parsing holds a message several
   times over and a batch shares one isolate's 128 MB.
5. `ingest()` is idempotent. It dedupes on `ingestId` and on `Message-ID`, so the same mail arriving via two
   of our addresses, or our own outbound copy coming back, is stored once with merged labels. It decides between
   Inbox and Spam (§5.6), threads the message (§5.5), runs the mailbox's rules on new mail in the same transaction,
   indexes it for search, and broadcasts `threads.changed` over WebSocket.

Failures retry with exponential backoff, 10 tries over about three hours. A message that still fails goes to its
mailbox's **Failed** box (a `failed` table in the Mailbox DO), which shows in the sidebar only while it holds mail.
From there a member can retry it (the job goes back in the queue, and `ingest()` removes it from Failed once it's
delivered), download the original, or delete it for good (a `deleted_messages` tombstone, like permanent deletion).
A try past the 10th lists it without parsing again: the earlier ones ended without reporting, so the Worker likely
crashed or ran out of time. The queue allows 10 more retries so that listing it is retried too, and only if all of
them fail is the job dropped, logged with its raw key. (There's no dead-letter queue: the Deploy button can't be
relied on to create one, and nobody would see it.)

### 4.2 Outbound

1. `POST /api/mailboxes/:id/send` validates the request (zod). It checks that `from` is one of **this mailbox's
   send identities** (`address_routes.can_send` on a domain with `sending = 1`), that attachments are this
   mailbox's own uploads (sizes re-read from R2, not trusted from the client). Files that would push the
   message past 5 MiB go as download links instead (§4.5).
2. `Mailbox.enqueueSend()` writes the message into the thread, labeled `outbox`, with status `queued`. For
   replies it computes `In-Reply-To`/`References` from the parent, capped at 2,048 bytes (root + newest IDs).
   It then inserts an `outbox` row with `send_at = now + delay` and sets a DO alarm.

   **Formatting:** the composer writes markdown (a Tiptap editor; `src/markdown.ts` fixes the dialect), and
   `noteBody()` (`shared/markdown.ts`) renders both parts from it: HTML with inline styles and no text colours,
   spaced like the editor, and plain text the way Gmail writes it for rich mail. The route sizes the message
   from those, and the DO renders them again with the file links in place.

   **Forwards** (`shared/forward.ts`) name the original message rather than copying it into the composer, the
   way EmailEngine's `reference` does. Below the note go Gmail's divider and header, then the original: its text,
   and its HTML document with the note and header inserted at the top of `<body>`, so its layout and styles
   survive. The files the sender kept are copied like uploads; images the HTML shows by `cid:` go inline and
   never as links. The forward joins the original's thread, with the same threading headers as a reply.
3. **Undo send / scheduled send:** until `send_at`, `cancelSend()` removes the message. The UI shows a 10 s
   undo toast. Delays up to 7 days work as scheduled send.
4. `alarm()` drains due rows. Each first copies its composer attachments to permanent message keys under `m/…`, and reads the attached
   ones, while still `queued`, so Undo still works and a copy cut short is redone. Undo deletes the message's own
   files from R2 (copies, a retry's files, its body), retried by the alarm if R2 refuses, except any a forward still
   sends from: a forward uses the original's files. Then
   it's marked `sending` → `env.EMAIL.send()` → marked `sent`, with the platform `messageId` stored as
   `provider_message_id` and registered in `thread_refs`, and legacy uploads enter retryable cleanup.
   Account-owned draft sources remain available to other drafts and queued sends. Only hourly draft cleanup
   removes them when no references remain and they are at least 24 hours old, including after a failed send is deleted.
   Transient errors (`E_RATE_LIMIT_EXCEEDED`, `E_DAILY_LIMIT_EXCEEDED`, `E_INTERNAL_SERVER_ERROR`,
   `E_DELIVERY_FAILED`, and `E_STORAGE` when R2 fails a copy or read) back off from 30 s up to 1 h, for at most 8
   attempts. Other errors are permanent and marked `failed` with the code.
5. **At-most-once on crash:** if an alarm finds a row still marked `sending`, the previous attempt died after
   handing off to Cloudflare. It's marked `failed` ("check Sent logs") rather than risking a duplicate send.
6. **Local delivery:** step 1 also resolves every recipient against the directory. Recipients routed only to the
   sending mailbox never need the internet: when the row leaves the outbox, the sent copy is labeled like inbound
   mail (`inbox`, plus the `+tag` label), tagged with their address, marked unread, and recorded as `delivered`.
   If every recipient is local, `env.EMAIL.send()` is skipped. Otherwise the message still goes to everyone,
   and the copy that loops back through MX merges into this one by Message-ID. Our addresses that live in
   *other* mailboxes still take the round trip.
7. **Retry:** a message that failed, bounced, or was rejected says who it didn't reach, with a Retry button.
   `POST /api/mailboxes/:id/messages/:messageId/retry` checks the sender and routes the recipients again, then
   `Mailbox.retrySend()` rebuilds the message from what's stored and puts it back in the outbox, addressed to
   everyone if it never left, or else only to the recipients whose servers refused it, so nobody gets it twice.
   It's the same message: it keeps its thread and the date it first went out, and each send's id goes in
   `sends`. A copy with nobody left in To addresses its Cc'd recipients there, since they're the only people it
   names. Undo doesn't apply: it would delete mail others already have.

### 4.3 Delivery status

An Email Sending **event subscription** per domain feeds `magnus-email-events` (setup creates it). `queue()` looks up which
mailboxes may send as `payload.sender` and offers the event to each. The one whose `sends` holds the message
ID applies it to `deliveries(message_id, recipient)` and rolls it up to a message status, worst first:
bounced > rejected > failed > complained > deferred > sent > delivered. The UI shows this as a badge on each
sent message. Every recipient a send goes to starts at `sent`, so a message reads delivered only once all of
them are. A retry restarts only its own recipients, so another recipient's complaint or deferral still shows.
Events from the earlier send are older, so they no longer apply to the retried recipients.

### 4.4 Live updates

The browser opens `GET /api/mailboxes/:id/live` for each of the user's mailboxes. The API authenticates the request and hands the upgrade
to the Mailbox DO, which accepts it with the **hibernation API**. Idle sockets cost nothing, and `ping`/`pong`
is answered by `setWebSocketAutoResponse` without waking the object. Every mutation broadcasts a small
event, and the client invalidates the matching TanStack Query caches. Whenever a socket opens, the first one
included, the client refetches mail as well: nothing that changed while it had no socket was sent to it.

### 4.5 Files too big to attach

Email Sending caps a message at 5 MiB, so larger files go as download links, the way Gmail's Drive links
work. Code: `shared/links.ts`, `worker/links.ts`.

1. **Upload** takes files up to 100 MB (Cloudflare's request body limit on Free and Pro plans).
2. **Split:** `planAttachments()` counts every part as base64 plus a fixed allowance for headers, then turns
   the largest files into links until the rest fits. Linking grows the body (step 3), so once anything is
   linked it splits again against the linked body. The composer runs the same function to mark linked files
   as you attach them, and the send route runs it again on the sizes in R2, refusing a body too big to send.
3. **Enqueue:** each linked file becomes an ordinary attachment row with a 128-bit `link_token`. The text part
   gets a block naming each file, its size, and link, above any trailing quote, where Gmail would fold it away.
   The HTML part gets a card per file in the same place (extension tile, name, size, View or Download), built
   from tables and inline styles so it holds up in Gmail and Outlook. HTML readers never see the bare URLs. The sent copy keeps both, so the sender sees what recipients
   got.
4. **Send:** every file is first streamed from `uploads/` to `m/…` like any attachment; only the attached ones
   are then read into memory.
5. **Download:** the link, `GET /f/<mailboxId>/<token>`, opens a plain page (no scripts) with the file's name,
   size, and sender, a preview when the browser can show it safely (§5.3), and a Download button. The bytes
   are at `/f/<mailboxId>/<token>/<filename>`, streamed with Range support, and `?download=1` saves them. The
   name in the path is only there for viewers to show and save as. Both are public; the token is the
   credential. The mailbox is checked in D1 before touching the Durable Object, since `getByName` would create
   one for any name.
6. **Stop sharing:** links don't expire, because an attachment stays readable in the recipient's archive forever
   and a link should too. Instead the sender can stop sharing a file from its Sent message (`link_stopped`),
   which turns the link into a 410 page naming the sender, and share it again, which revives the same link.

### 4.6 Push notifications

Web Push with VAPID, on WebCrypto alone. Code: `worker/push.ts`, `worker/push-api.ts`, `src/push.ts`, `public/sw.js`.

1. **Subscribe:** Settings › Notifications asks for permission, registers `public/sw.js`, and subscribes with the
   install's VAPID key, which is made on first use and kept in `settings` like the session secret. It's never
   replaced: a push service only takes pushes signed with the key a subscription was made with.
2. **One per session:** `PUT /api/push` stores the subscription against the session, not the person. A session is one
   browser, so it has one subscription, and `ON DELETE CASCADE` ends it with the session: signing out, suspension, or
   removal. The insert lands only while the session is live and isn't an admin impersonating someone, checked in the
   same write, since the session cookie stays cached for minutes after revocation. Signing in over someone's session
   ends it (`endReplacedSession()`), so a shared browser stops showing their mail. Impersonation is the exception:
   Better Auth keeps the admin's session to return to. When a session ends in the app, or notifications are turned
   off, the browser also drops its subscription (`src/push.ts`), since a push service holds pushes for a device that's
   offline and one could otherwise reach whoever signs in next. Signing in waits for that before showing the new
   account (its passkey offer included), and Google sign-in, which leaves the page, does it first. The hourly cron
   forgets subscriptions whose session expired unused, which Better Auth never deletes.
3. **Notify:** once `ingest()` stores new mail its verdict puts in the inbox, the queue consumer pushes to every
   member of the mailbox with a live session: the sender, subject, and snippet, encrypted to the browser (RFC 8291) so
   the push service can't read it, at `Urgency: high` so a dozing phone gets it at once. The tag is the ingest id, so
   mail fanned out to two of your mailboxes shows once. Spam doesn't notify, even sent to a `+inbox` tag, and neither
   do copies of mail already there or mail the outbox delivers locally (§4.2). A VAPID token is reused until an hour
   before it expires, since Apple refuses ones refreshed more than hourly; it's kept in `settings`, as a Worker runs in
   many isolates.
4. **Failures:** a push service answering 404 or 410 has dropped the subscription, so it's deleted. Anything else is
   logged, with the start of its answer (never read whole: an endpoint can be any https URL), and not retried. The mail
   is in the inbox either way, and a retried job would find it delivered.
5. **Click:** the service worker tells an open window (not a message body's frame) to route to the thread, so a draft in
   progress survives, or opens one. Every push shows a notification, even one it can't read, since Safari stops
   delivering to sites whose pushes show nothing.

### 4.7 Importing mail from another provider

Settings › Import mail takes a folder or files, dropped or chosen. Proton's
[Export Tool](https://proton.me/support/proton-mail-export-tool) writes one `mail_<date>_<time>/` folder holding
`<id>.eml` and `<id>.metadata.json` per message, plus `labels.json`; Gmail's
[Takeout](https://takeout.google.com/settings/takeout/custom/gmail) writes one mbox of All mail; Thunderbird keeps an
mbox per folder; any other folder of `.eml` or mbox files works too. Code: `shared/import.ts`, `src/import.ts`,
`src/mbox.ts`, `worker/mail/import.ts`.

1. **The browser reads the folder** and pairs each message with Proton's details: Inbox, Sent, Trash, Spam, and
   Starred become those labels, the person's own folders and labels become labels, named and nested as they were
   (`Work/Clients` is Clients inside Work, keyed `work-clients`), Archive and All mail need none, and Unread carries over. Where a message was comes first among
   its labels, so one with more than 20 loses only some of its own. Drafts are left out, since drafts here live in
   the directory (§3), and so is mail Proton couldn't export as a message. A folder counts as Proton's export when
   one of these files in it is shaped like Proton's (`{ "Version": …, "Payload": … }`); another program's
   `labels.json` or `.metadata.json` anywhere else, or one over 1 MiB, is left alone. In an export, only version 1 is
   read, with Unread 0 or 1 and the id its `.eml` is named by: a message
   whose details are missing or can't be read is listed as unreadable rather than guessed at, and an export whose `labels.json` is
   missing or unreadable is refused, since the person's own folders and labels would be lost. An `.eml` with no
   details is filed as archived and read, or Sent when it's from one of the mailbox's addresses.

   **mbox files** are any other file whose first line is a `From ` line with an asctime date (RFC 4155; the date
   check is mutt's `is_from()`, so a body line nobody escaped doesn't split its message). Each is streamed through
   once (`splitMbox()`, a few hundred MB/s and a few MB of memory whatever its size), keeping only where each message
   is and its headers; the bytes are sliced from the file again as each is sent, and `>From ` lines lose one `>`
   (mboxrd). Takeout's `X-Gmail-Labels` place a message, ahead of any Thunderbird flags it kept: decoded first, since Gmail encodes the whole header when a
   label isn't ASCII, and split on commas outside quotes, then Inbox, Sent, Spam, Trash, and Starred become those labels, Unread carries over, Drafts
   are left out, Gmail's other labels (Important, Opened, Archived, the inbox categories) need none, and the person's
   become labels. Without it, the file's folder places it: Thunderbird keeps subfolders in `<name>.sbd/`
   (`Work.sbd/Clients` is `Work/Clients`; one under Sent is still sent mail), names its own folders Inbox, Sent, Trash, Junk, Archives (by year, all
   archived), Drafts, and Templates (left out), and Gmail's over IMAP under `[Gmail]`. Thunderbird's
   `X-Mozilla-Status` says read, starred, and deleted but not yet compacted away (left out), and `X-Mozilla-Keys`
   holds its tags; other programs write `Status: R` and `X-Status: F`. With none of them, mail is read. The same
   Message-ID in two files (Thunderbird keeps Gmail's mail in All Mail and in each folder it's in) is sent once, in
   both places, and read only if both say so; when one copy is a draft (Gmail keeps those in All Mail too), it's left
   out, unless another copy says it was sent. Leaving the page stops the reading.
2. **It sends each message on its own**, newest first and four at a time (big ones alone, since the Worker reads
   each whole), to `POST /api/mailboxes/:id/import`, with where it goes in the query (one schema checks each label),
   and each of its own labels' paths as a parameter of its own, since a name can have a comma in it. Paths that would
   take the URL past Workers' 16 KB are left out, and their labels arrive named after their keys. Failures on the way are retried; being signed out or
   losing the mailbox stops the import. The page has to stay open, and says so.
3. **The Worker reads only the headers** to refuse what isn't mail and to fill in the envelope the message never had:
   the mailbox's enabled addresses it reached (Delivered-To, then the recipients, and Bcc for sent mail), and for
   sent mail the one it came from too, so mail one of them sent another is filed under both. Failed lists it under
   each of them too. Mail that names none of them (to or from an old
   address at the provider it came from, or one disabled here) goes under the mailbox's first address, so views of an
   address show it. Its id is a ULID whose randomness is a digest of the mailbox and the bytes, so the same file is
   the same message: importing a folder again adds nothing twice, and doesn't bring back mail deleted for good. A
   date from the future counts as now, so a deleted original isn't kept until then. The original goes to R2 and an
   `InboundJob` with `imported` set to the inbound queue, which parses it like new mail (§4.1). If the job can't be
   queued, the original stays for the browser to retry; one never retried is overwritten by the next import of that
   file, or deleted with the mailbox. It's never deleted on the spot: another upload of the same file can have
   queued it.
4. **`ingest()` places it as it was there**: its labels instead of a verdict (§5.6), its read state, and
   `direction = 'out'` for sent mail, which keeps its Bcc. Each label's path defines it and the labels it sits in
   (`importLabelChain()`; past three deep, the rest of the path names the innermost: `A/B/C/D` is "C - D"). Labels
   the person has named stay as they are, but one still named after its key, as an earlier import left it, takes on
   its name and place, even when the mail itself is already here, so importing again fixes it. Its recipients join the contacts, and are trusted unless
   this mailbox has judged them already, since the import is older than that judgment. The `Authentication-Results`
   in the file aren't kept, even one naming Cloudflare, since nobody here checked them; so imported mail has no
   verified sender, and marking it as spam judges nobody. A message already here by Message-ID stays as it is:
   nothing of the imported copy is kept, and its id is tombstoned like deleted mail's, so importing the file again
   once the mail here is deleted for good doesn't bring it back. Failed mail keeps `imported`, so retrying it from
   Failed still places it.

**Signing in to Proton instead.** The same page can do the export too, so nobody has to run a terminal program.
Proton's Export Tool (the official Linux build, unmodified and pinned by sha256) runs in a Cloudflare Container that
belongs to a `ProtonImport` Durable Object, one per mailbox. Code: `container/proton-export/`,
`worker/proton-import.ts`, `src/components/ProtonImport.tsx`, and the contract between them in
`shared/proton-export.ts`.

1. `POST /api/mailboxes/:id/proton-import` claims the mailbox's one job, starts the container, and hands the login
   and password to the wrapper on its private port (`server.ts`). The wrapper runs the tool with the login in its
   environment and writes the password when it asks, then drops it. Nothing stores either: a container that dies
   takes the sign-in with it, and the job fails as interrupted. Each start is one sign-in, and a mailbox gets five an
   hour, so Magnus can't be used to guess someone's Proton password.
2. The wrapper reads the tool's output (`session.ts`) and turns its prompts into questions for the page: the 2FA code,
   the mailbox password, or Proton's human check (a link to verify.proton.me, then Continue). Every answer, stop, and
   clear names the import and question it's for, so one meant for an earlier import or question is refused before it
   reaches the tool. Passwords go as typed. A failed sign-in stops there: the tool would try the same password twice
   more.
3. The Durable Object's alarm polls the wrapper every few seconds. Once the tool writes `labels.json`, it takes the
   exported `<id>.eml` and `<id>.metadata.json` pairs a batch at a time, places each with `protonPlacement()` and
   files it with `importMessage()`, exactly as a dropped folder's would be, then deletes it from the container's
   disk. What became of each is kept by Proton's id, so a message filed again after a crash isn't counted twice.
   Whether the job is still running, and its starter still in the mailbox, is checked again just before each message
   is filed. Every request to the wrapper has a deadline (10 s, a minute for a message), and one that fails on the
   way is tried again next alarm rather than taken as the message's fault.
4. When the tool is done and nothing is left to file, the job is done. A finished, failed, or cancelled job asks the
   tool to stop (it signs out of Proton) and destroys the container once it has, or after 30 seconds. Questions left
   unanswered for 15 minutes, or the person leaving the mailbox, cancel it. Only whoever started it sees Proton's
   questions, answers them, or stops it; other members see the progress.

The tool's own log, which holds the account's encrypted keys, never leaves the container's disk, and the wrapper
logs only phase names. Local dev starts no containers; `PROTON_EXPORTER_URL` points at one run by hand.

Imports share the inbound queue, so a large one can hold up new mail by the minutes its backlog takes to drain. Every
filed message is announced live, and the client refetches at most once a second, so a large import stays cheap for
open tabs.

## 5. Cross-cutting design

### 5.1 Authentication and authorization

- **Better Auth** runs at `/api/auth/*` with the email-code, passkey, and admin plugins. You sign in with a
  passkey, with a 6-digit code emailed to your *sign-in email*, with a password once you've set one, or with
  Google if its client ID and secret are set. Each yields a 30-day rolling session cookie backed by D1.
- The sign-in email has to be outside this install: setup and adding a person refuse an address at one of
  Magnus's domains, since its codes would land in the inbox they unlock. Adding a domain warns about anyone
  whose sign-in email is there, because it can't be refused (their address may predate the domain).
- **Passkeys** keep you in when codes can't reach you: that inbox moved into Magnus, or Email Sending is down.
  After a code sign-in the app offers to add one; Settings → Sign-in lists and removes them. Adding one needs a
  session under 15 minutes old (`freshAge`), read from D1 rather than the cookie cache, and not an admin's
  impersonation, so a stolen or revoked session can't plant a passkey that outlives it. A passkey is bound to
  the hostname it was made on (one Better Auth instance per origin), so one made on a custom domain doesn't work
  on `workers.dev`. Each challenge is a D1 row used once; asking for them is rate-limited per IP.
- **Passwords** are optional. Settings → Sign-in sets or replaces yours (`/api/auth/save-password`), under the
  same rules as adding a passkey, so a forgotten one is replaced after signing in with a code. Better Auth's own
  ways to change, reset, or set someone else's are turned off. An admin can reset someone's from People, which
  deletes it and ends their sessions; passkeys and Google stay. At least 15 characters (NIST SP 800-63B-4's
  minimum for a password used on its own), and refused if Have I Been Pwned has seen it: only the first 5 hex
  characters of its SHA-1 leave the Worker. Stored as scrypt hashes in `auth_accounts`.
- **Nobody signs up.** `auth_users` is the list of people, and admins add them. Codes are only sent to
  people who exist (`disableSignUp`), though the page answers the same for anyone, and Google only signs in
  an existing person, matched by email.
- Codes go out through Email Sending from `login@` the oldest domain that can send, or the `LOGIN_CODE_FROM`
  secret when it's set. They expire after 10
  minutes, die after 3 wrong guesses, and are stored hashed. Sign-in endpoints are rate-limited per client
  IP (3 a minute), counted by Cloudflare's rate limiter (`ratelimits` in `wrangler.jsonc`) rather than in D1,
  which cost every auth request a read and a write. Its counts are per Cloudflare location and roughly kept.
- **Roles** are the admin plugin's: `admin` or not. Role changes and suspensions go from the browser straight
  to the plugin (`/api/auth/admin/*`); adding and archiving people goes through `/api/admin`, since that also
  creates or hides their mailbox. Suspending or archiving someone ends their sessions at once. A session cookie
  vouches for itself for up to 5 minutes without asking D1, and Better Auth renews it from the cookie alone, so
  everything that matters asks D1 whether the session still exists: reading mail (`Reader`, `worker/directory.ts`),
  admin powers (`isAdminNow()`), and every Better Auth endpoint but signing in and out. Archiving also refuses
  their mail, and keeps them and their mailbox until an admin restores them or deletes them for good; deleting
  for good checks, in its own writes, that the caller is still a signed-in admin. You can't change your own role,
  suspend yourself, or archive yourself.
- Mailbox access requires a `mailbox_members` row and a live session, and sending as an address requires
  `address_routes.can_send` on a domain that can send.
- One Better Auth instance per origin the Worker is reached on (`workers.dev`, a custom domain), so OAuth
  callbacks return to the same host and only that origin is trusted.
- The session secret is generated on first run and kept in `settings`. Anyone who can read D1 can already
  read every session, so it adds no exposure, and there's no secret to set when deploying.
- Requests whose `Origin` is another site (form posts, WebSocket upgrades) are refused, so another page
  can't ride the session cookie. Better Auth checks its own endpoints.
- Why not Cloudflare Access: it signs you in on its own domain before the app loads, which fights the
  installable app (login redirects inside a home-screen app, manifest and service-worker fetches
  without the cookie) and leaves no room for in-app sign-in such as passkeys.
- Local dev: `DEV_USER_EMAIL` in `.dev.vars` signs that person in for real (a server-made one-time code), and
  only on localhost.

### 5.2 Setup and Cloudflare configuration

A fresh install has no people, so every page leads to `/setup` until someone claims it. The claim needs a
Cloudflare API token, which also proves ownership: setup lists the token's accounts and Workers and looks for
**the exact version that's running** (`CF_VERSION_METADATA`). Only the account that deployed this install can
see that version, so a stranger who finds the `workers.dev` URL first can't take it over, and a renamed
Worker is still found. The claim is a single `INSERT OR IGNORE` into `settings`, so two racing setups can't
both win. The first admin is created server-side with the admin plugin and signed in with a one-time code that
never leaves the Worker.

Turning a domain on (`worker/connect.ts`) is five idempotent steps, each checked before it acts:
Email Routing on the zone (removing another provider's MX records only after the admin confirms), a catch-all
rule sending every address to this Worker, Email Sending on the domain, an event subscription from Email
Sending to the queue this Worker consumes but doesn't produce to, and MTA-STS. The directory's `receiving` and
`sending` flags follow what Cloudflare reports after every step. Setup and the admin Domains page run the same
steps. Until the admin confirms the move, a domain whose mail goes elsewhere gets only the steps that don't touch
receiving (Email Sending and its events), so it can be set up and its old mail imported first.

MTA-STS (RFC 8461, `worker/mta-sts.ts`) makes servers that support it deliver only over TLS to the MX hosts a
policy names, so an attacker on the path can't strip encryption or redirect the mail. Cloudflare publishes the
policy for Email Routing's MX hosts and keeps its id current, so Magnus follows
[Cloudflare's recipe](https://developers.cloudflare.com/email-service/configuration/mta-sts/) and owns neither:
`_mta-sts.<domain>` is a CNAME to Cloudflare's id, and a Workers route on a proxied `mta-sts.<domain>` sends
`/.well-known/mta-sts.txt` to this Worker, which proxies Cloudflare's policy.

- **A route, not a custom domain.** Attaching a custom domain needs Workers Scripts · Edit, which would let the
  saved token replace this Worker and read every mailbox. A route needs Workers Routes · Edit, which adds
  little to the DNS · Edit the token already has.
- **The policy is published before it's announced.** The host and route go in before the CNAME, so a sender
  that finds the id can always fetch the policy.
- **The policy only stays up while it's true.** The Worker serves it only while the domain is in the directory,
  receiving, and its live MX records (DNS-over-HTTPS) are Cloudflare's. Otherwise it answers 404, and senders'
  cached copies expire within a day (`max_age: 86400`). Without this, a domain that left for another provider
  would keep telling senders to deliver only to Cloudflare. If Cloudflare's policy can't be fetched, the Worker
  answers 502. It never makes up a policy, since a wrong one turns mail away.
- **Another policy already there** is replaced only while moving mail here, which the admin confirmed with the
  MX records. It names the old provider's servers, so leaving it would bounce mail. Otherwise the step stops
  and names the records or route to delete. Records that don't route requests, like a verification TXT, stay.

TLS reporting (TLS-RPT) isn't set up. Its reports would arrive as mail that nothing reads yet.

The token setup is given is saved, so admins don't paste one again. The `Vault` Durable Object encrypts it
(AES-256-GCM) and keeps the key, which never leaves the object; only the ciphertext goes in `settings`
(`worker/vault.ts`, `worker/settings.ts`). Keys and data live apart, as OWASP recommends: a D1 backup or read
token reveals nothing, and Durable Object storage is only reachable from outside (Data Studio, its query API)
with edit access to this Worker, audit-logged. The key is stored as raw bytes, since workerd can't persist a
`CryptoKey`, and imported non-extractable for each use. The browser never holds the token after it's pasted;
admin endpoints read it server-side, and replacing it first checks that the new one can see this install. Setup
never reads the saved token, since pasting one is how setup proves ownership.

Forgetting it deletes the ciphertext and the key, but D1 Time Travel and Durable Objects' point-in-time recovery
keep both for 30 days, so revoking the token in Cloudflare is what ends it for certain.

### 5.3 Rendering untrusted HTML

Email HTML is hostile by default. Four layers protect the client:

1. **HTMLRewriter** (streaming, in the Worker) strips `script`, `iframe`, `object`, `embed`, `form`, `base`,
   `link`, `meta refresh`, every `on*` attribute, `ping`, and `javascript:`/`data:text/html` URLs. It rewrites
   `cid:` images to authenticated attachment URLs. Remote images (`src`, `srcset`, `background`, CSS `url()`)
   are pointed at `/api/remote-image`, which fetches them from the Worker (no cookies, referrer or reader IP;
   public http(s) hosts only; raster types only, never SVG; cached by Cloudflare), so senders see Cloudflare,
   not the reader. Tracking pixels (`worker/trackers.ts`: tiny or hidden images, known open-tracking URLs) are
   swapped for a blank pixel and marked `data-blocked-src`; the client counts them and offers "Load anyway".
2. **CSP** on the body response: `default-src 'none'`, no scripts, inline styles only, `img-src` limited to
   self/data (so a remote image the rewrite missed stays blocked), `form-action 'none'`, `base-uri 'none'`.
3. **Sandboxed iframe** without `allow-scripts`. `allow-same-origin` is safe without scripts and lets inline
   images authenticate and the frame auto-size.
4. **Attachments** show inline only when `preview()` in `shared/files.ts` allows it: raster images, common
   video and audio, and PDF, never HTML or SVG. They're served as the allowlisted type rather than the
   sender's label (a page named `photo.png` goes out as `image/png`, which browsers won't run); everything
   else downloads as `application/octet-stream`. Every file response carries a `sandbox` CSP, which Chrome's
   and Firefox's PDF viewers both tolerate, and honours `Range`, so video and audio seek without downloading
   first. An HTML or SVG attachment can't execute on the mail origin.

### 5.4 Deliverability

Cloudflare manages SPF/DKIM on `cf-bounce.<domain>`, IP reputation, soft-bounce retries, and suppression lists.
Your part:

- Keep **DMARC** at `p=quarantine` or stricter, with `rua` pointing at a mailbox here (reports arrive as mail
  and can be parsed later).
- Always send a text part (the composer renders one from its markdown).
- Give the app a custom domain before sending large files. Their links point at the app's host, and filters
  distrust `workers.dev`, which phishing kits use heavily.
- Watch bounce and complaint rates. The delivery badges surface them per message.

### 5.5 Threading

Threading is RFC 5322 first, heuristic second:

1. Every known Message-ID (inbound headers and Cloudflare-assigned outbound IDs) maps to a thread in
   `thread_refs`. An incoming message joins the first thread matched by `In-Reply-To`, then by `References`,
   newest first. Imported mail (§4.7) comes in any order, so it also maps up to 64 of the ids it answers (unless
   it's spam) and is matched by its own Message-ID, which lets a message join the replies that came before it. When
   it matches several threads, its earlier messages started apart (two replies before what they both answer), so
   they become one. Live mail and imported spam do none of this: anyone who writes in could claim an id, or join two
   conversations, that way.
2. If a message *claims* to be a reply but nothing matches, it falls back to the normalized subject
   (`Re:`/`Fwd:`/`AW:`… stripped) where the sender is already a participant, within 30 days. This covers
   replies whose parent Message-ID we never saw. Imported mail skips it: imports come in any order, so the
   parent can still be on its way.
3. Everything else starts a new thread. Unrelated "Hello" emails never merge.

An imported thread is titled by its oldest message, whichever came first. Live mail keeps the first message's
subject, since anyone can set a Date. Proton's exports add the message's own internal id
to `References` (`<id@protonmail.internalid>`, named in `X-Pm-Internal-Id`); it's dropped, or every exported message
would look like a reply.

Outbound replies carry `In-Reply-To` + a trimmed `References` chain, so Gmail, Apple Mail, and Outlook thread
them too.

Within a thread, the same headers say which message each one answers (`replyParents()`: `In-Reply-To`, else
the nearest `References` entry that's here, matching any id a retried send went out under). The client lays
that out as a tree that only branches where replies fork (`src/replies.ts`), so a thread without forks reads
as a plain list.

### 5.6 Spam

Modern spam passes SPF, DKIM, and DMARC, so authentication alone catches forgeries, not spam. What tells them
apart for one person's mailbox is who you know, and what you've said about who you don't, the way
[mox](https://www.xmox.nl/features/#hdr-junk-filtering) judges senders by your own mail.

- **Verified senders.** The queue counts the From address as verified when DMARC passed for its domain or, for
  domains without a DMARC policy, a DKIM signature or the envelope sender's SPF passed for that domain or a
  parent of it (a child of a shared domain can belong to anyone). Only a verified sender can be trusted or
  marked, so a forged From address can't borrow a friend's standing or get them marked as spam.
- **Standing.** Each mailbox keeps a `senders` table: marking a thread as spam marks who verifiably sent it, and
  taking a thread out of Spam into the inbox (Move to inbox) trusts them. A thread from one sender speaks for
  them; in a conversation with several, someone already trusted isn't marked for what the others sent. The Not
  spam button answers for one message and its sender only (`judgeMessage()`). Writing to someone trusts them too,
  and everyone a mailbox had written to before this existed starts out trusted. The latest judgment stands.
- **Checks** (`worker/mail/checks.ts`). Mail from a sender the mailbox doesn't know (`Mailbox.needsCheck()`) is
  sorted into personal, transactional, newsletter, outreach, spam, or phishing. Cloudflare's Clef, a Workers AI
  decision model that returns a probability per category, reads every such message (about 500 ms and a few
  hundred tokens). Not Clef Flash: it scored a mailbox-quota phish at 0.23, and 0.18 with a line claiming the
  mail was personal, where Clef gave both 0.78. When Clef's odds that it's unsolicited (outreach, spam, or
  phishing) land between 0.2 and 0.9, Workers AI's DeepSeek V4.1 Flash reads it too and its category stands. It
  also reads mail Clef calls outreach with less than 0.8 on outreach itself, since outreach can be let through and
  phishing can't. It's a Workers Paid model held to 20 requests a minute, shared with the mail agent; a check it
  can't answer goes back in the queue, and one that keeps failing ends up unchecked (below). The models read a bounded summary (sender, whether it's verified, subject, up
  to 5 Reply-To addresses, 10 file names, each cut to 200 characters, link hosts, and the body as the recipient
  sees it, cut to 4,000 characters), and their answers are validated. Mail from known senders never reaches them,
  so a message written to sway a model can at most get a stranger's mail into the inbox. Nor does a deleted
  mailbox's: the directory is asked again just before the call. A check that fails puts the job back in the queue with the failure
  counted (`checkFailures`, 30 then 60 seconds later), so failures elsewhere don't use up its tries. After the
  third, the mail is delivered to Spam as unchecked, saying so: not held for an outage, not let through unseen.
- **Reading HTML** (`readHtml()`). The app shows the HTML part when there is one, so that's what the models read,
  not a plain-text part the sender could make say something else. HTMLRewriter parses the whole document as the
  iframe renders it, and only visible text counts toward the 4,000-character budget, so padding that isn't seen
  (markup, empty elements, zero-width characters, a `<form>` the sanitizer removes) can't push the visible part
  out (plain-text mail is cleaned the same way). Subtrees under `display: none`, `hidden`, `opacity: 0`, a closed
  `<dialog>`, or a `<canvas>`, `<video>`, or `<audio>` (whose fallback doesn't show) are skipped, as is a closed
  `<details>` but for its first summary; `visibility` and a zero `font-size` hide text until a descendant sets
  them again; inline styles are parsed as declarations (comments, custom properties, `!important`). Form controls
  count with their values, images that don't show (no source, a remote one, blocked by default, or a `cid:` with
  no attachment) with their alt text. Link hosts come from anchors with something showing in them (and at most 5
  image-map areas), resolved with `URL` after decoding character references, so
  `https://trusted.example@phish.example/` reads as `phish.example`; the first 40 are kept. It's best-effort: text
  drawn by CSS (`content:`), hidden by a stylesheet class, or behind a character reference outside the common ones
  isn't read, and only a browser could. Evading it gets a stranger's mail into the inbox, where all of it went
  before there were checks; who's trusted, forged senders, and Spam clicks don't depend on it.
- **Verdicts.** `Mailbox.ingest()` decides, in order: failed its domain's authentication → Spam; a judged sender
  → their standing; verified mail from one of this install's own addresses → Inbox; anyone else → the checks'
  call (spam and phishing → Spam; cold outreach → Spam unless the mailbox's Settings › Spam says otherwise). Standing is read inside the insert's transaction, so a click can't land
  between the check and the write, and it overrides a check made before the sender became known. Each inbound
  message keeps its verdict, and mail in Spam shows it with a Not spam button, like Gmail's "Why is this message
  in spam?". Every Spam or Not spam click on mail the filter placed otherwise logs the verdicts it got wrong
  (`spam verdict corrected`, no content or addresses), to tune the thresholds by.
- **Screener** (opt-in per mailbox in Settings › Spam, kept with the mailbox's other settings in its `_meta`). Like HEY's, mail from
  first-time senders waits in a Screener view, listed while it holds mail, instead of the inbox. Account mail
  (the checks' `transactional`: receipts, codes) still goes to the inbox, spam to Spam, and unchecked mail waits
  in the Screener. Let in trusts the sender, Spam marks them, and either moves all their held mail at once, since
  the Screener asks once per sender. Both answer for that message's sender alone (`judgeMessage()`), not others in
  its thread; one whose address can't be verified only has that message moved. Writing to someone lets them in too.
  A first-time sender replying in a conversation already in the inbox, or one the mailbox wrote in, isn't held,
  since half a held conversation would show in the inbox anyway. A sender stops being first-time once mail from
  them is taken (delivered, and not in Spam or the Screener); mail from before verdicts were kept has no verified
  sender, so it doesn't count.
- **Rules** (`shared/rules.ts`, `Mailbox.ingest()`, `/api/mailboxes/:id/rules`). Each mailbox has up to 100 ordered
  rules: conditions on From, To, Cc, any recipient (the address it came to counts with and without its +tag),
  subject, body, List-Id, any header, attachments, a verified sender, or mail from a list, all or any of them,
  each negatable; and actions: a label of the mailbox's own, skip the inbox, star, mark read, Spam, Trash. They run
  on new mail after the verdict has placed it, in order, and a rule can stop the ones after it. They don't run on
  imported or forged mail, nor on duplicates. A rule's Spam or Trash judges nobody, and who the mail is from is
  learned from where the verdict put it, so rules and sender standing stay apart; mail a rule takes out of the
  inbox, or marks read, doesn't notify. Up to 20 rules can also have an AI condition in plain English. The queue
  asks `Mailbox.aiRules()` for enabled rules through the last AI rule, which gives none for mail going to Spam or
  unchecked mail, so no model reads spam or unchecked mail. `aiRuleCandidates()` walks them in order and stops if an
  earlier static `stop` rule matches, so shadowed AI rules cost no model call. Those whose
  other conditions match go to Workers AI's gpt-oss-120b (`worker/mail/rules.ts`) in one call per
  message, with the same bounded summary and untrusted-data instruction the checks use and a strict JSON schema
  for the answers; the reason it gives (cut to 200 characters) is kept with the message. A failure queues the job
  again like a failed check (`ruleFailures`) and carries the checks' answer (`check`) so the sender isn't checked
  twice; after the third, the mail is delivered with those rules unmatched (logged as `rules unchecked`). A rule
  can be tried on the newest 1,000 inbound messages outside Trash and Spam (`/rules/preview`, its AI condition
  unchecked) and, without an AI condition, applied to what it matches (`/rules/:id/apply`).
- **Mail agent** (`worker/agent.ts`, `POST /api/agent`, the app's right-hand panel). Workers AI's DeepSeek V4.1
  Flash, with function calling, answers in a loop of at most 8 tool-calling steps (plus a tool-less synthesis step if
  the budget runs out) and streams each step live over SSE when requested (`Accept: text/event-stream`): it can run
  structured searches (`query`, `from`, `to`, `label`, `unreadOnly`, `hasAttachment`, `since`, `until`, `mailboxId`,
  `addresses`, cursor pagination), look up contacts, check counts and spam settings, analyze top senders and rule
  hits/shadowing, read conversations (the newest 10 messages, visible rendered HTML via `readHtml()` cut to 4,000
  characters, plus link domains, verification, verdicts, attachments, and rule runs), list and save synced drafts
  (`draft_reply`, `create_draft`, opening directly in the composer without ever sending), list and make labels,
  label, archive, star, mark read (with exact 1-click Undo via `POST /api/agent/undo`), judge a message's sender,
  and list, preview, AI-test (`test_rule`), write, reorder, delete, and apply rules. The system prompt preloads the
  user's labels, sendable identities, and open view/thread so common tasks take fewer round trips. Every tool —
  read-only tools included — checks the signed-in session and restore state through `mailboxAccess()`, so revoked
  sessions or someone else's mailbox are refused before anything runs or prompts. Adjacent read-only tool calls run
  concurrently; mutating tools stay sequential. It reads hostile mail, so mail is passed as untrusted data stripped
  of hidden HTML and invisible characters, and actions that could hide or lose mail or teach the spam filter (Trash,
  Spam, the Screener, archiving, read state, judging a sender, creating, changing, reordering, deleting, or applying
  rules) never run from `/api/agent`. They come back as a `pending` action, with what they'll do in plain words, and
  run only from `/api/agent/approve`, which checks them again. The app keeps the conversation (40 messages, validated
  in the tab's sessionStorage, cleared on sign out) and sends it with each question; the server keeps nothing, and
  rereads at most 120,000 characters of earlier tool results.

### 5.7 Reliability summary

| Failure | Outcome |
| --- | --- |
| Parser crash or DO unavailable during ingest | Queue retry with backoff, then listed under Failed to retry, download, or delete; raw message kept in R2 |
| Duplicate delivery (queue at-least-once, same mail to two aliases) | Idempotent on `ingestId` + `Message-ID` |
| R2 or Queue failure inside `email()` | Handler throws instead of accepting; the sender gets `421 4.3.0` and retries |
| Transient Email Sending error | DO alarm retries with backoff |
| Permanent send failure, bounce, or rejection | Retry from the message, to just the recipients it didn't reach |
| DO evicted mid-send | Marked failed rather than possibly duplicated |
| Bad deploy | Roll back to the previous version in the dashboard; raw mail accepted meanwhile is in R2 |

## 6. Cost at personal scale

- Workers Paid ($5/mo) is required for Email Sending to arbitrary recipients and includes 3,000 outbound
  emails a month.
- Inbound, D1, DO, R2, and Queues usage for one to a few people sits inside the plan's included allowances.
- Importing from Proton runs a container (1 vCPU, 4 GiB, 8 GB disk) only while an import does. The plan includes
  25 GiB-hours of memory, 200 GB-hours of disk, and 375 vCPU-minutes a month, about six hours of importing; past
  that it's about 4¢ an hour, plus up to 7¢ for the CPU it uses.
  The one variable is R2 storage for large attachment archives (~$0.015/GB-month).
- Spam checks only read mail from senders a mailbox doesn't know. Clef costs $0.24 per million input tokens,
  about 0.012¢ a message, inside Workers AI's free 10,000 neurons a day for several hundred messages. DeepSeek V4.1
  Flash ($0.30/M input, $1.20/M output) reads only the ones Clef isn't sure of, about one in six of real mail on
  `bench/models`.
- Rules cost nothing unless one has an AI condition. Then gpt-oss-120b on Workers AI ($0.35/M input, $0.75/M
  output) reads a message once, for all such rules, only when one's other conditions match and the mail isn't
  going to Spam: about 1,500 tokens in, a few hundred out.
- The mail agent costs only when asked: each question is one to eight calls of DeepSeek V4.1 Flash ($0.30/M input,
  $1.20/M output, $0.006/M for input it has cached), each rereading the conversation and its tools' results, most
  of it cached. `bench/models` measures what each model call costs and gets right, to choose models by.

## 7. Checked on the pilot install

The local simulator can't prove these, so they were checked against real Cloudflare on derped.dev:

1. **Returned `messageId` vs. the delivered `Message-ID` header.** They match. `env.EMAIL.send` returned
   `<…@derped.dev>` and the recipient got that exact header, so reply threading can rely on it.
2. **Event subscription `payload.messageId` vs. the binding's `messageId`.** Same id, in the same bracketed
   `<…@derped.dev>` form, not the `0101018f…-msg-…` shape in the docs' examples. `applyDeliveryEvent` still
   accepts the raw or bracketed form.
3. **Does onboarding Sending on a domain that already has mail rewrite its existing `_dmarc` record?** No. It
   left derped.dev's `_dmarc` record as it was. Still review `wrangler email sending dns get <domain>` before
   applying.
4. **What the sending server sees when `email()` throws.** A temporary failure. Email Routing replies
   `421 4.3.0 Upstream error, please check https://developers.cloudflare.com/email-routing/postmaster …` and
   logs "worker script threw an exception" as a temporary error. The sender retried the same message after
   24 s and again 67 s later. So a brief R2 or Queue outage delays mail instead of bouncing it.

Still open:

5. **Does the 5 MiB limit count base64 or raw bytes?** Magnus assumes base64, so files over about 3.8 MB go as
   links. If a 4.5 MB attachment sends fine, `encodedSize()` in `shared/links.ts` can count raw bytes instead.

## 8. Roadmap

The web app is the only client, so it has to be good on phones and good enough to live in all day.

**Next: daily-driver essentials**

1. **Mobile layout + installable app (PWA)**: implemented. The list and a thread take turns on small screens, and
   a manifest installs it to the home screen on iOS and Android, or as a desktop app. There's no offline mode:
   signed-in responses are `no-store`, so nothing of an account outlives its sign-out.
2. **Push notifications** (Web Push, VAPID): implemented (§4.6). iOS only delivers web push to home-screen apps,
   which item 1 covers. Not yet: clearing a notification once its mail is read elsewhere, and following a browser that
   replaces its subscription (`pushsubscriptionchange`, Firefox) instead of waiting for it to be turned on again.
3. **Drafts**: implemented with private, account-scoped D1 storage, version checks, and a device-local recovery
   journal. Attachments live outside the temporary upload prefix; hourly cleanup keeps referenced files.
4. **Keyboard shortcuts** (j/k, e archive, r reply, c compose, / search), **bulk select**.
5. **Mailbox import**: implemented for Proton's Export Tool, mbox (Gmail's Takeout, Thunderbird, and others), and
   folders of `.eml` (§4.7). Still to come: folder names as labels for plain `.eml` exports.

**Later**

6. **Rules and filters** per mailbox: implemented (§5.6, Rules), with plain-English AI conditions. Not yet: Settings ›
   Rules and "Filed by rule" in the thread (the API is in), forwarding and auto-reply actions, person and admin
   scopes, and Sieve (docs/RULES.md). The mail agent is in (§5.6, Mail agent); not yet: drafting replies, an undo
   for what it did, suggesting and cleaning up rules.
7. **Image proxy** through the Worker so "Show images" doesn't leak your IP.
8. **Workers AI**: category labels and thread summaries (spam and phishing checks are in, §5.6). Use
   **Vectorize** for semantic search next to FTS5.
9. **Vacation responder** via `env.EMAIL.send` (skip auto-submitted and list mail; honor `Auto-Submitted`).
10. **DMARC aggregate report parsing** from the `rua` mailbox into a dashboard.
11. **Retention/export**: per-label retention, full mailbox export (raw `.eml` is already in R2).

**Decided against:** IMAP and JMAP servers (see §1).
