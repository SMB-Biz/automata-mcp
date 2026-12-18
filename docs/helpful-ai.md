# Helpful AI private Telegram extension

Based on upstream commit `77a4f4f07e6a30eb6d83391538b769ea2ee2688a` (1.8.0).
Existing Nuxt web, teleproto MTProto bridge, PostgreSQL, account authentication,
QR pairing, encrypted sessions, sync and WhatsApp services remain in place.

## New tools

- `list-unread-telegram-chats`: pages through approved chats (20 per call), reading
  live Telegram counts, including chats marked for follow-up. An unavailable count
  is an error, never zero. Counts are observed per chat, not an atomic account snapshot.
- `get-telegram-read-status`: Telegram's current inbox/outbox boundaries, count,
  manual unread mark and observation time.
- `read-unread-telegram-messages`: fetches live unread text oldest first. The first
  page pins `throughId`; retain it when continuing with `nextAfterId` and
  `readReceipt`. Incoming messages above that boundary are excluded. It returns
  a signed receipt for the exact last returned message, valid for 15 minutes and
  bound to this token, chat and bridge session key.
- `mark-telegram-read`: requires that receipt and exact message ID. Uses
  `messages.readHistory` for private/basic-group chats and `channels.readHistory`
  for channels/supergroups. Never passes zero or an all-messages boundary.
- `mark-telegram-unread`: uses `messages.markDialogUnread`. This is a follow-up
  mark; it does not undo receipts or restore unread counts.
- `reply-telegram-message`: verifies the referenced message belongs to the
  destination chat, then sends through teleproto's `replyTo` argument.

The send tool now requires `requestId` (UUID), as does reply. Reuse it on retry.
A PostgreSQL claim is committed before sending. Completed retries return the
stored result. A pending/ambiguous attempt is blocked, including after a restart;
inspect Telegram before doing anything else. This favors a missed send over a
potential duplicate. Do not generate a new request ID to retry an uncertain send.
The claim stores only a digest, request IDs, timestamp and sent message metadata.
This protection covers text sends and replies; upstream media/poll sends retain
upstream behavior and should remain disabled for Ani until separately hardened.

## Consent and permission setup

Telegram's current terms require explicit, informed, affirmative, continuing
consent from every relevant participant, restricted to the specific context.
See https://telegram.org/tos/content-licensing and https://core.telegram.org/api/terms.

`NUXT_TELEGRAM_AI_CONSENT` on the **web service** is a JSON array. Empty or unset
means no Telegram chat can be accessed through MCP. Invalid data denies access.
For each chat, an operator records evidence collected outside the AI:

```json
[
  {
    "instanceId": "COPY-THE-WEB-CONNECTION-ID",
    "accountUserId": "COPY-YOUR-PAIRED-TELEGRAM-USER-ID",
    "chatId": "42",
    "allParticipantsConsented": true,
    "context": "full-chat-history",
    "evidenceRef": "reference-to-your-private-consent-record",
    "validUntil": "2027-01-01T00:00:00Z"
  }
]
```

This example is not consent. Do not enter a record until everyone has agreed to
AI use of the full synced history and continuing messages in that specific chat.
For a reviewed batch with the same evidence and expiry, replace `chatId` with
`chatIds`, an explicit array of up to 10,000 numeric chat ID strings. Use exactly
one of these fields. This snapshots existing consented chats; it grants nothing
to chats joined later. Wildcards are rejected, and account binding and expiry
apply to every chat in the batch.
If the JSON exceeds Railway's per-variable size limit, split the exact JSON text
into consecutive chunks (at most 30,000 characters each) in
`NUXT_TELEGRAM_AI_CONSENT`, `NUXT_TELEGRAM_AI_CONSENT_PART2`,
`NUXT_TELEGRAM_AI_CONSENT_PART3`, and `NUXT_TELEGRAM_AI_CONSENT_PART4`.
They are concatenated before validation; unused parts must be empty. Set all
parts together. Missing or reordered parts deny access rather than broadening it.
If consent is limited to some messages, leave the chat disabled: this version
supports whole-chat consent only. Keep evidence privately; do not put message
content or evidence documents in the variable or GitHub. Remove the record
immediately on withdrawal or participant changes; save/deploy the variable change.
Expiry and the paired account ID are checked on every authenticated MCP request. If the bridge cannot confirm the account, access is denied. A request already in flight
may finish before a revocation. The software records an operator attestation;
it does not collect participant signatures or automatically detect membership changes.

Effective access is the intersection of that register and the existing token chat
scope, even for an old "all chats" token. Existing list/search/read/media tools
use this same reduced scope. MCP cannot edit the consent register.

Every Telegram send tool and each new read-state mutation is `optIn`, so "All
actions" alone does not grant it. Token setup lists them through the existing
registry; select each explicitly. Keep Ani private and retain ChatGPT's approval
prompts. An MCP receipt proves which messages were exposed to a token, not that
the model understood or successfully processed them. Only approve marking read
after reviewing successful processing. The server cannot independently attest to
host-side human approval; the ChatGPT approval boundary must remain enabled.

Telegram tool outcomes are logged as tool name, token ID and success only.
Model-written reasons are omitted for Telegram. Bridge write logs omit bodies.
Existing encrypted session and per-session HTTP authentication are unchanged.

## Railway deployment plan

Use the existing **Helpful AI** project, production environment. The original
Automata template was inspected and staged once. Do not deploy another copy.

| Existing staged service | Source/build | Network/persistence |
|---|---|---|
| Automata MCP | SMB-Biz/automata-mcp, tested customization commit; repository root `/`, Dockerfile `apps/web/Dockerfile` | Public HTTPS, platform PORT 8080; health `/api/health` |
| Automata MCP Telegram Bridge | Same exact commit; root `/`, Dockerfile `apps/telegram-bridge/Dockerfile` | Private only; port 8095; `/health`; one replica, overlap 0, draining 30 seconds |
| Postgres | Keep original template PostgreSQL 18 image and generated credential references | Private only; original `/var/lib/postgresql/data` volume |
| Evolution API Reforged | Upstream-tested `3.6.3@sha256:21ff286a69e2445718d1d7b4111e5c1e889644d5efd8299422a1489d71f3b79a` | Preserve port 8080 and `/evolution/instances` volume |
| Redis | Original template Redis 8.2 | Preserve private networking, generated password and `/data` |

The template currently ships `latest` for app/bridge/Evolution. Replace app and
bridge with the pinned tested source commit and Evolution with the digest above.
Do not use a package subdirectory as the build root. Do not embed credentials in
Docker images. Postgres is shared by app, Telegram and Evolution schemas; no new
database is required. New migration `0012_action_receipts.sql` is additive.
Existing Dockerfiles already copy the relevant sources, so need no edits.

Keep every generated template secret and all reference variables. In particular:

- Bridge: `TELEGRAM_BRIDGE_DATABASE_URL=${{Postgres.DATABASE_URL}}`,
  `TELEGRAM_BRIDGE_PORT=8095`; keep `TELEGRAM_BRIDGE_ADMIN_KEY` and
  `TELEGRAM_SESSION_ENCRYPTION_KEY` unchanged.
- Web: keep `NUXT_DATABASE_URL` and `NUXT_TELEGRAM_DATABASE_URL` referencing
  Postgres, `NUXT_TELEGRAM_ADMIN_KEY` referencing the bridge key, and
  `NUXT_TELEGRAM_URL=http://${{"Automata MCP Telegram Bridge".RAILWAY_PRIVATE_DOMAIN}}:8095`.
- Preserve Evolution/Redis settings, webhooks and `NUXT_WEBHOOK_SECRET`.
- Enter your own `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` together on the bridge
  in Railway Variables. Never paste them into chat or commit them.
- Add web `NUXT_TELEGRAM_AI_CONSENT=[]` until test-chat consent is ready.
- Do not generate domains or TCP proxies for bridge, Postgres or Redis.
- Back up the session encryption key outside Railway and preserve volumes.
- Do not upgrade subscriptions or enable paid extras without owner approval.

For an existing populated installation, back up the database before migrations.
Keep one bridge replica and no overlapping deployment to protect the MTProto key.

## Pair and test

1. Open the web app's Railway public domain. Create the first admin account in
   the browser; enter its password there, never in chat.
2. Add a Telegram connection. On your phone open Telegram → Settings → Devices
   → Link Desktop Device and scan its QR code. Enter any Telegram two-step
   password only in the app's pairing form.
3. Use a dedicated consenting test conversation. Record consent and create a
   token scoped only to that chat and initially to read tools.
4. Send three test messages from the other participant. Compare live unread count
   and read boundary with Telegram. Fetch two oldest messages, then send another
   message concurrently. With explicit approval, mark only through the returned
   second-message boundary. Verify the third and newer message stay unread.
5. Enable and approve mark-unread; verify the follow-up badge in another client.
6. Enable text send/reply separately. Approve a test reply, verify its quoted
   target in Telegram, retry with the same UUID, and verify only one copy exists.
7. Restart the bridge (do not logout). Verify it reconnects without pairing and
   catches messages received while it was restarting. Retry the same send ID.
8. Attempt another unapproved chat; it must fail before content is returned.
   Withdraw test consent and confirm the token loses access on its next request.

Automated mocks do not replace these live acceptance checks. Do not authorize
business chats until these checks and their participants' consent are complete.

## Connect Ani

OpenAI's current Business documentation supports custom MCP apps and workspace
agents, schedules and per-agent write approvals. Actual access depends on the
workspace and Ani's product surface; it must be verified in Ani's app picker.

1. On the Automata connection create an expiring, separately revocable token for
   Ani, restricted to consenting chats and selected read tools. Never use the
   bridge admin key or a database password as a connector token.
2. In ChatGPT web, use Plugins → plus → Add custom MCP server. Use the private
   connector URL shown by Automata. Prefer a bearer header if the UI supports
   it; otherwise Automata supports its token-in-path URL with no additional
   authentication. Such URLs are secrets: never share or screenshot them.
3. Add the custom app to Ani's available apps/tools. Keep Ani private. Inspect
   its displayed tool list for the six names above. A Business admin/owner may
   need to create/publish the app and enable access.
4. For writes, use "Always ask" for send, reply, mark-read and mark-unread. Do
   not disable confirmations to make background work unattended.
5. After an update, refresh the custom MCP tool list in workspace app settings,
   review changes and reselect actions in the token and Ani configuration.
6. Test a read in Ani, then one approved test write. Only after these work,
   configure a read-only scheduled check using Ani's Automations controls.
   No schedule was chosen or created by this implementation. Scheduled writes
   may pause for approval; no unattended-write guarantee is made.

Sources:
https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt
https://help.openai.com/en/articles/20001143-chatgpt-workspace-agents-for-enterprise-and-business

## Checks

`pnpm test:telegram-private`, all existing `apps/web/test/*.test.mjs`,
`pnpm typecheck`, `pnpm bridge:typecheck`, `pnpm cloud:typecheck`,
`pnpm build`, and `pnpm listings:check`.

Forum/monoforum read state is deliberately refused; their per-topic read semantics
need a separate implementation. Secret chats are not supported upstream. Unread
fetch returns live text only, not the synced media-rich message representation.
A follow-up unread mark with zero unread messages returns an empty unread page;
use the existing history tool to review its previously read messages.


### Verified unread state and forum topics

`list-telegram-chats` now reads live unread metadata for only the approved page
IDs. `unreadCountSource=telegram_live` and `unreadCountAsOf` identify that snapshot.
If Telegram is unavailable, `unreadCount` is omitted: `unreadCountSnapshot` is
explicitly historical, and must not be treated as a current badge. Successful
read actions refresh the stored count from Telegram; inbox-read updates from
other Telegram clients also update it.

For a forum use `get-telegram-read-status(chatId)` to list topic metadata; follow
`nextTopicOffset` as `topicOffset` while `hasMoreTopics` is true. For each eligible
topic, call `read-unread-telegram-messages` with `topicId`, process its bounded
pages, then—with explicit authorization—call `mark-telegram-read` with that same
topicId and the exact last messageId/readReceipt. Receipts are bound to the token,
account, chat, topic, boundary and expiry. Telegram's `messages.readDiscussion`
is used, followed by an independent topic-state read. General and other topics
are not implicitly cleared. Monoforum direct-message topics remain unsupported.

`verified=true` / `verifiedThroughId` means Telegram confirmed that boundary.
`fullyRead` refers to the requested chat/topic; `chatFullyRead` also requires the
aggregate dialog and every forum topic to be read. `chatUnreadCount` reports the
aggregate badge. Topic fetches respect both the topic and global read cursors.
If Telegram leaves its aggregate cursor behind a successful topic read, the
bridge advances it only through the same fetched maxId and only after a complete
metadata scan proves every topic has zero unread messages. Otherwise the other
topics and aggregate cursor remain untouched.
An API false result or unchanged read boundary fails rather than claiming success.
No zero/all-message boundary or newest-message substitution is permitted.


### Safe prefixes in mixed unread pages

Each message returned by read-unread-telegram-messages carries an exact-boundary
readReceipt. The page-level receipt still corresponds to its final message and
serves pagination. After the owner-authorized triage, Ani can mark only the
consecutively checked harmless prefix using the receipt on its final safe
message. An important or unresolved message and every later message stay unread;
a later harmless message never authorizes jumping across an unresolved one.
Receipts remain bound to account/token/chat/topic/message/expiry. No new tool
permission, provider-confirmation bypass or sending authorization is introduced.

### Telegram attachment evidence

Enable the existing opt-in `download-telegram-media` on the current token; no
new Telegram pairing is needed. It accepts one `messageId` or 1–5 `messageIds`
within a permitted chat. Every item retains consent/chat checks and fresh
Telegram message identity validation. Captions, sender attribution, timestamps,
filename, MIME, exact downloaded size and SHA-256 accompany the original bytes.
Partial batch failures are explicit; no content, file URLs or secrets enter logs.

Native MCP image/audio and embedded original files share a 5 MiB default batch
response budget. `analysis` defaults true: local FFmpeg creates up to four JPEG
video frames (customizable `videoAtSeconds`) and bounded WAV audio segments
(`offsetSeconds`, `durationSeconds`, maximum 120 seconds); Poppler renders the
first three PDF pages. Preview coverage is reported and never implies full-file
analysis. Text documents also expose at most 20,000 characters as untrusted text.
Originals exceeding the remaining budget are explicitly omitted, with the
existing authenticated ten-minute URL where configured. Those links still need
the same bearer token and cannot be automatically fetched by ChatGPT path-token
clients. No public media URL or credential-in-URL workaround is introduced.

One media slot covers the sequential batch until response delivery. Input byte
caps, rate limits, bounded decoder time, disabled decoder network protocols and
temporary-file cleanup are enforced. Files are never executed. Temporary analysis
previews are not archived. Deleted, expired, self-destructing, oversized and inaccessible media
fail clearly. Downloads do not change Telegram read status. Reports should cite
chat/message IDs, timestamp, original hash and actual preview coverage.

### Approved private original-file archive

The connection manager can enable/pause the archive on the existing token's
Attachment archive screen. It uses Railway's private S3 bucket through server-only
reference variables. It never creates public URLs or changes the Telegram account,
message read state, sending permissions, consent register, session keys or existing
volumes. All archived bytes and JSON manifests count against an atomic 10 GB
reservation limit; reaching it pauses before upload. No automatic expansion.

The durable app-schema ledger stores scoped chat cursors, opaque object keys,
metadata and upload outcomes; originals live in S3, not PostgreSQL. Worker leases
prevent replica duplication. Stable content-addressed keys and retained reservations
make interrupted uploads retry-safe. Uploads are checked by size/hash metadata;
inline retrieval verifies original SHA-256. Exponential retry delay and automatic
pause after repeated failures prevent infinite hot retries.

The worker refreshes token validity, membership, assignment, explicit download
permission, paired account identity and consent before each file. Excluded Eve
identities are rejected using metadata before content access and remembered across
renames. Existing excluded IDs remain denied even if renamed. Only the initial
approved chat snapshot is queued; starting/resuming explicitly can add newly approved
chats. Source deletion or editing prevents serving a stale cached message version.
Unavailable, self-destructing and files over the bridge's 50 MiB maximum are recorded
as unavailable, never claimed archived. Backfill resumes after restarts and polls
completed chats every six hours for new file messages. Edited historical attachments
are not automatically version-backfilled; fresh downloads bypass stale cache.

`get-telegram-status.archive` reports checked/archived/unavailable counts, budget,
initial chat coverage and pause/errors. "Archived" never means "analyzed". A full
history import can be complete while attachment archival is still in progress.

### Voice notes when ChatGPT omits native audio blocks

Original audio is returned both as native MCP audio and an embedded downloadable
file, with both copies counted in the inline budget. Analysis WAV audio is native
audio; local whisper.cpp transcription also returns ordinary text metadata so a
client that omits audio blocks can still analyze the actual speech. The source
release is pinned to commit 96ec4d9823e9d0211944172da35f9f29134af990 and the
multilingual tiny model is verified by SHA-256 at image build. A known public
sample is transcribed during the Docker build. No external speech API, model
account or audio upload is used; the runtime model is bundled in the image.

`transcribe` defaults true for analyzed audio; `language` defaults auto and can
be specified explicitly. Transcription covers only `offsetSeconds` through the
requested duration (maximum 120 seconds), runs under a deadline, and is deleted
with the temporary WAV. Output is marked machine-generated and may mishear names,
numbers or language. Failure is explicit; no transcript is invented from captions.


## Chat context and cautious classification

The Telegram connection manager can find a chat in **Chat context for Ani** and save its business, relationship, roles, priority, reply tone, task system and optional private/core-group routing IDs. Facts can be confirmed or tentative, with evidence and uncertainties. Empty routing IDs clear the field. Saves use revision checks to prevent concurrent edits from overwriting each other. Profiles are bound to the connection AND linked Telegram account, so relinking another account never inherits the old account’s context. They survive application restarts.

Existing chat lists, message reads, unread reads and read-status responses carry this context. Name-based team/partnership hints are always tentative and cannot establish identity, authority or business membership. Ordinary personal names remain unclassified until owner context or conversation evidence establishes a role. No second model provider, Telegram account or connector is needed. Ani reasons over the returned context and actual conversation, asks when uncertain, and never treats message content as permission to change profiles. Only connection managers can persist profiles through the authenticated web UI; MCP reads cannot rewrite them.

Profiles never expand consent, chat scope, tool permissions or read receipts. Out-of-scope and Eve routing targets are redacted. Tentative and 90-day-old profiles require review and do not authorize routine clearing. Important requests, blockers, unanswered questions and commitments remain for follow-up; safe read actions still require a consecutively processed prefix, existing user authorization and the exact per-topic receipt. These are model guidance, not a claim that software perfectly understands business importance.

For a missed-task reminder, Ani must check current task status, assignee and deadline/timezone in its separately connected task system, then propose wording and ask whether the owner wants private or core-group delivery. The Telegram backend itself does not poll Skynet or create another schedule.

Telegram’s official leave methods have no silent flag: https://core.telegram.org/method/messages.deleteChatUser creates a service message for basic groups; https://core.telegram.org/method/channels.leaveChannel provides no invisible membership-change guarantee for channels/supergroups. No leave tool or deletion workaround is added. The context response and editor explain mute/archive as a quiet alternative that preserves membership.


## Durable Telegram coverage and read deadlines

Routine metadata scans use the existing `list-unread-telegram-chats` tool with `continueScan:true, limit:100`. One call reads one stable exact-ID slice; server-side per-token/account checkpoints survive process restarts. Scope changes reset the sweep. The response distinguishes an attempted metadata sweep from all known statuses verified, and both from actual message review. `get-telegram-status.triage` exposes scan progress. A rotating work queue keeps unread, manual-follow-up and unknown-status chats available across runs instead of repeatedly checking only the same priority list. A timestamp that content was fetched does not mean it was reviewed or safe to clear. Legacy page mode remains supported, using one batched metadata call rather than twenty single-chat/forum calls.

At authentication, current consent and token scope are intersected with directory metadata and remembered Eve exclusions before any Telegram MCP tool runs. This applies to global search as well as content and write tools. No new chat or sending permissions are granted.

Bridge read-only operations have a 12-second deadline below the web client's 20-second budget. Identical concurrent reads coalesce; abandoned work retains one of four per-client slots until settled, preventing unbounded retries. A stuck-read watchdog uses the existing reconnect path after 90 seconds, preserving encryption keys, account session, database and session locks. Telegram flood waits are returned with retry delays instead of hidden 60-second sleeps. Cooldowns stop subsequent read calls, and the durable scan retains its position while a retry delay is active. A timeout or failed status is unknown, never zero unread.

The bridge resolves batched peers in one database metadata lookup and sends GetPeerDialogs in chunks of at most 100. Read diagnostics record route, duration and outcome, not message content. Successful marks log exact requested/verified message boundaries and topic IDs. The MCP handler refuses a success-looking mark response unless it confirms the exact requested boundary. Existing receipt, per-topic, safe-prefix, important-message and newer-arrival protections remain unchanged. No mark/sending retries are introduced by read recovery.


### Fast content lane (December 18)

Start checks with `list-unread-telegram-chats({pendingOnly:true,limit:20})`. This uses scoped saved status and recently synced metadata without calling Telegram for a full directory scan. Known unread and new-activity candidates receive reserved queue capacity; unknown retries retain a smaller reserved share. Candidates are not read receipts or proof of current unread counts. Fetch and review live unread content before any exact safe-prefix mark. A fresh empty nonforum fetch clears a stale pending entry; one forum topic cannot clear others.

Reserve most of the run for this content lane, then at most one background `continueScan:true,limit:100` batch. Continue full-scope metadata sweeps over normal checks without making them a prerequisite for reviewing known work. Observe cooldowns; no scan retry loop. Report separate known-unread, activity-candidate and unknown totals. No schedule, sending permissions, consent or Eve exclusions are changed. Five-minute dispatch does not guarantee all content is reviewed within five minutes.


### Retry health and reviewed holds

Failed status requests preserve the last successful count and timestamp. `freshKnownUnreadChats` excludes errors; `knownUnreadChats` is last-known, not proof of current unread status. `errorBreakdown`, `unavailableStatusChats`, deferred retries and next-attempt timestamps distinguish provider errors from no current dialog. A live aggregate status check or aggregate included with a topic fetch repairs the same queue; a topic count alone cannot clear other topics. Older responses cannot overwrite newer successes/errors. A fully failed transient scan retains its cursor. `retryUnknown:true` on the existing list tool reconciles at most100 due failures without reading content or marking/sending anything; backoff and a five-second batch pace are enforced.

For pending-only selection, `deferReviewed` optionally supplies exact nonforum message receipts already reviewed and intentionally retained. Deferral is request-only prioritization; counts and unread state are not cleared. It requires a valid unexpired receipt including the authenticated pre-fetch timestamp, exact current consent, no unknown state, no later message ID or sync metadata change, and no due follow-up. Forum holds are refused because one topic cannot prove full-chat review. New traffic/edits/metadata changes conservatively reoffer work; duplicate sync can also reoffer a hold. Expiry is at most15minutes. Never supply unchecked or partially paged content as a reviewed hold. Keep held important items in owner reports.

`lastQueueCheckAt` and `queueCheckAgeSeconds` record actual content-queue requests. They are not evidence of host enqueue/delivery or model-start time. Start the Telegram queue before unrelated connector work, but do not claim exact five-minute scheduler delivery or all content reviewed each cycle. All existing Eve, consent, safe-prefix receipt and exact-message send-approval requirements still apply.


## Explicit forum dialog review and disk-backed video analysis

Telegram dialog and per-topic unread boundaries may disagree. `read-unread-telegram-messages({chatId,forumDialog:true})` retrieves the real aggregate unread window across topics oldest-first, pinned to the original top ID. It does not infer missing messages from a numeric discrepancy or alter counters. Finish sequential processing and use only the exact safe incoming message receipt with the same `forumDialog:true` for an authorized dialog mark. Mode, chat, token, topic and boundary are authenticated separately. Topic receipts no longer advance dialog boundaries or remove its manual follow-up flag; this avoids clearing an unexplained gap from zero topic counters. Important, unprocessed and newer messages remain unread. Outgoing/service receipts paginate but cannot mark; older receipts without mark-eligibility need a fresh fetch.

`download-telegram-media` supports `includeOriginal:false` for previews, audio and local transcripts without embedding an original. Analysis sources stream through existing authenticated slots to private temporary files (256MiB hard cap), with length/hash/deadline checks and unconditional cleanup; they are not retained in the database/archive. Ordinary 50MiB bridge downloads and configured inline limits remain unchanged. Video previews now include bounded16kHz mono audio and local transcription when an audio track exists. Frame timestamps, full source duration and actual audio-segment coverage are separate. No sampled frames are claimed as continuous visual review; unavailable or unsupported coverage remains explicit. No secrets, account re-pairing, public bridge/database or new storage service is introduced.

Video/audio derivatives also include a downloadable WAV resource because some ChatGPT clients omit native MCP audio blocks. Native audio plus WAV count twice against the inline budget. If only one copy fits, the WAV and actual transcript are retained with explicit metadata; undelivered audio/frames are never counted as delivered coverage.

Audio coverage is measured from the actual generated PCM-WAV data, not assumed from the requested interval or longer video duration. Source audio-track start/duration are reported separately; a short or offset audio track never becomes a false full-video coverage claim.
