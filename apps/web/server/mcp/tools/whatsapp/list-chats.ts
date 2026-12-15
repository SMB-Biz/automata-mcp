import { z } from 'zod'

/**
 * Read tool. Chat scope is applied by filtering rather than refusing — a listing
 * is the honest answer to "what can I see", so a scoped token sees its own
 * conversations and simply does not learn the others exist.
 *
 * **This answers with one page, and says so.** `listChats` returns a `ChatPage`
 * whose `hasMore` means "more conversations exist past this page", and dropping it here left the
 * only read tool that presents a page as a complete listing — the exact gap
 * `read-messages` and `list-tables` both carry an envelope to close. A model
 * told nothing concludes these are all the conversations there are.
 *
 * Page size stays fixed, but every page is reachable, including pages where
 * scope filtering hides every row. An empty filtered page is not completion.
 *
 * Fresh within a minute, not live: the account's whole listing is read once
 * and shared by every page and caller for `CHAT_ACTIVITY_TTL_MS` (`chats.ts`,
 * #174), so a chat whose message arrived seconds ago can still sit lower down.
 *
 * `phoneNumber` on a LID chat discloses nothing a token could not already reach:
 * its evidence is the LID chat's own rows, and `filterChatsToScope` keeps it only
 * when the LID is in scope. A person folded into one row (`jids`) is cut to the
 * halves the token holds, never widened — scope is literal JIDs — and a cut
 * half is reported as a count, not an id.
 */
export default defineKindTool({
  name: 'list-chats',
  kind: 'whatsapp',
  category: 'read',
  summary: 'Lists chats, most recent first.',
  title: 'List WhatsApp chats',
  description:
    'List recent WhatsApp conversations, most recently active first, with the '
    + '`jid` needed by read-messages and send-text-message. `number` is present only '
    + 'for chats addressed by phone number: a jid ending in `@lid` is a WhatsApp '
    + 'privacy alias whose digits are not a phone number. A `@lid` chat carries `phoneNumber` only '
    + 'when WhatsApp has revealed the number behind it on a live message; its absence means the '
    + 'number is unknown to this connector, not that the person has none. Even when present, '
    + 'reply by the chat\'s `jid`, never by `phoneNumber`. A person WhatsApp stored under both a '
    + '`@lid` and their phone number is listed once, under the `@lid`, with both ids in `jids`; '
    + 'read-messages on that `jid` reads both. `linkedOutOfScope` means part of that person\'s '
    + 'conversation is under an id this connector may not read. Includes conversations imported from the '
    + 'phone when the account was paired, not only ones active since. If this '
    + 'connector is scoped to specific chats, only those are listed. This '
    + 'answers with one page, most recently active first: when `hasMore` is true '
    + 'there are older conversations it did not include. Continue with nextPage, '
    + 'even if this filtered page is empty, until hasMore is false. Pages may shift '
    + 'as activity changes; overlap and deduplicate chat IDs during monitoring. '
    + 'Do not report a partial listing as all chats. It carries no read or unread '
    + 'status: whether the user has read a message is not available to this '
    + 'connector, so say so rather than telling the user they have, or have no, '
    + 'unread messages. Timestamps are UTC.',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  inputSchema: {
    page: z.number().int().min(1).max(100000).default(1).describe('1-based page of conversations, most recently active first. Follow nextPage while hasMore is true.'),
  },
  handler: async ({ page }) => {
    const { instance, scope } = useMcpAuth()

    const { chats, hasMore } = await listChats(instance, { take: 200, skip: (page - 1) * 200, strict: true })
    const visible = filterChatsToScope(scope, chats)

    return {
      // `count` is what survived scope; `hasMore` is about the page underneath
      // it, so a scoped token can legitimately see few chats and still be told
      // there are more.
      count: visible.length,
      page,
      hasMore,
      ...(hasMore && {
        nextPage: page + 1,
        note: 'This is one page of conversations, ordered by most recent activity, '
          + 'and there are older ones it does not include. Do not tell the user '
          + 'these are all their chats. Continue with nextPage even if this '
          + 'filtered page is empty. Deduplicate chat IDs if activity shifts pages.',
      }),
      chats: visible,
    }
  },
})
