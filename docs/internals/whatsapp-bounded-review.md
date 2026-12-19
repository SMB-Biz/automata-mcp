# WhatsApp unread review and media

The web tools read provider-synchronized Chat counters via exact-JID findChats and incoming unread records through the existing read-only message database. They never write the Evolution database. Counts can lag the phone; unknown/mismatched state must not be treated as zero. Linked JIDs remain distinct read scopes.

`read-unread-whatsapp-messages` shapes sender/text/media exactly as history reads, oldest first. Each eligible message has a 15-minute HMAC proof for only its consecutive prefix, bound to token, instance, exact JID, ordered IDs, timestamps and content hashes. Hidden controls or unreadable edits block proofs beyond them. Retrieval does not establish semantic safety: the agent must review content and attachments, retain important/uncertain items and follow the owner's authorization.

`mark-whatsapp-read` requires that prefix and proof, rechecks current records, then invokes the new authenticated/socket-guarded `markMessageAsReadBounded` engine route. An older engine lacks that route and fails without a read mutation. The pinned custom engine independently checks the current prefix and content digest, preserves group participants and LID keys, calls actual WhatsApp read receipts and bounded chatModify app-state with the checked last message, and only then mirrors precisely acknowledged incoming IDs and recounts. A network failure cannot produce database-only success. Web then checks provider counters and remaining incoming records; `verified:false` must not be reported as success. Retries with a changed/already-read prefix fail closed.

Build `apps/whatsapp-engine/Dockerfile` at the repository root. It uses the exact original3.6.3 image digest and exact upstream source commit; applies auditable TypeScript source changes, compiles and replaces only dist in the same image. No migration, session path, credential, volume or engine dependency changes. The existing Railway Evolution service should keep its name, variables, private endpoint and mounted volume; no duplicate database/service is needed. Roll back to the original image if pairing/health regresses; bounded marks will then refuse until fixed.

Media remains explicitly opt-in. `download-whatsapp-media` uses existing scoped lookup, reference validation, full stored keys and byte-integrity checks. Up to5 files share one inline budget and one delivery-held connection slot. Originals use native image/audio or embedded resources. Local previews reuse the Telegram PDF/video/audio sandbox: first3PDFpages, up to4timestamped video frames, up to120seconds audio and optional local transcription. Temporary files are deleted. State actual coverage; previews are not full-file analysis. Source cap defaults25MiB, inline cap5MiB. Expired/view-once/oversized/corrupt/unsupported media is not silently analyzed. Authenticated links require the same token and may be unusable to ChatGPT path-token clients.

Eve/name exclusions and scope checks precede new content reads. Operational logs contain IDs, timestamps, verification and counts, not private message bodies/media keys. Existing per-chat consent and permission gates remain authoritative. No automatic sends are introduced.

## Live-test hardening

Canonical message digests sort nested JSON object keys so postgres.js and Prisma decoders cannot disagree solely on object insertion order. Missing incoming fromMe values are normalized to false only after the database incoming predicate and proof checks. Engine failure logs contain stage/error class/codes and validation booleans, never raw messages or credentials. A failed receipt, app-state or acknowledgement step cannot produce a fabricated success.

PDF previews require runtime fallback fonts and now include bounded per-page pdftotext extraction (first3pages,20,000characters/page) where available. Missing or scanned text is not inferred. WAV previews retain one downloadable copy when a second native-audio copy would exceed the shared inline budget, matching Telegram behavior; omitted coverage stays explicit.

Unread directory scans use metadataOnly listing (no last-message previews or provider-content fallback), then authenticated readStatesBounded batches of at most100 exact approved JIDs. The engine selects only remoteJid/unreadMessages/markedAsUnread inside the authenticated instance. Protected chats are removed before that provider request and counted separately from unknown states; out-of-request response IDs cannot enter results. Directory page size100/scanVersion provider-batch-v1 replaces the earlier25-entry format: restart the metadata cursor once on version change, preserving actual message-review checkpoints. Finish all pages before claiming account coverage.


## Upstream read-state blocker observed December 18, 2026

Live testing reproduced Baileys7.2.0/baileys-core0.6.1 failing to decrypt the regular_low app-state collection, then rejecting chatModify with409 “app-state collection is not synchronized.” This matches open upstream report https://github.com/WhiskeySockets/Baileys/issues/3198, which also reproduces on7.2.4 and after re-pairing. A version bump or relink is not a tested remedy. Preserve keys, encryption and MAC/integrity verification. Never replace this with a local-database-only mark or report success from read receipts alone.

The bounded action now attempts its exact chat-state change BEFORE sending read receipts, so this known synchronization failure stops before emitting a read receipt or mirroring read state. If any later step fails, verify the real provider state and report uncertainty; never broaden the target. User-facing errors explain the blocker without leaking internal URLs. Unread snapshots, text reading and media retrieval remain available; automated mark retries stay paused until a safe upstream/provider fix is live-tested.


## Bounded recovery of the read-state collection

The pinned library can remain stuck when the server’s `regular_low` snapshot
cannot decrypt. An owner-authorized exact mark that fails at this step now
requests peer operation 8 from the existing paired phone, once per two minutes.
It does not send chat text or mark any message; the original failed mark remains
a failure. Automatic marks stay paused until a controlled live test succeeds.

Only an authenticated own-account response matching the outstanding request is
accepted. An exposed sender device must be device zero. Only `regular_low` is
supported. Compressed/uncompressed payloads are size-limited; records must have
valid index/key/MAC fields. Keys come from the unchanged authenticated session.
The complete LT hash must match the primary’s supplied hash, and a newer version
is committed under the library’s existing collection mutex, with a final live
connection/request check. No account/chat action from the recovered records is
replayed. Eve, messages, chat rows, read receipts and approvals are not changed
by recovery. A later exact read request must re-fetch/review and pass all proofs.
Other collections, bad hashes, missing keys, unsolicited/replayed replies,
regressions and stale connections refuse without overwriting the session.

Protocol references: Baileys `PeerDataOperationRequestType` value 8 and
`SyncDCollectionFatalRecoveryRequest`; whatsapp-rust pinned
`ec30606e790b56e357213901eab07a3e2ebf18f4` `SyncdSnapshotRecovery` schema and
`AppStateProcessor::apply_snapshot_recovery`. Unlike a permissive decoder,
this does not ignore decryption or disable integrity verification.

## Persisted keys and paired-phone reply handling

The engine auth store must restore protobuf JSON with
`AppStateSyncKeyData.fromObject`, not `create`: `create` leaves base64 byte fields
as strings. The engine image exercises the actual pinned protobuf implementation
with a serialize/load byte-preservation regression. Strict 32-byte normalization
also guards the app-state processor; malformed inputs do not become new keys.

Only recovery peer operation8 uses bare protocol-control encoding to the paired
phone; normal chat mirroring remains unchanged. Its request ID is reserved before
send. Replies require own-account direction, canonical owned PN/LID identities,
known request identity, and primary device zero when exposed. An empty participant
introduced by Baileys `cleanMessage` is absent, not a different sender. Unknown
PN/LID identities do not become equivalent merely because their digits match.
Optional own-PN→LID lookup is local-only (`useUSync:false`) and bounded to five
seconds; inbound recovery never waits indefinitely for network discovery.

Do not claim marking is operational from CI or connection health alone. A fresh
bounded live mark and sustained connection observation are required. Server
`item-not-found` after a fresh pairing is not an empty/read chat. Keep unread
messages and automatic marks paused if the collection or recovery is unverified.
