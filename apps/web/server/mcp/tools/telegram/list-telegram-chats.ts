import { z } from 'zod'

/**
 * Read tool. Scope is a predicate in the SQL: a scoped token lists its own chats
 * and never learns the others exist.
 *
 * Unlike `list-chats` this pages. Naming a WhatsApp chat costs Evolution's whole
 * contact table per call, so that tool keeps the page size to itself; a Telegram
 * listing is one indexed query against the bridge's database, so paging is cheap
 * and the caller may walk it.
 */
export default defineKindTool({
  name: 'list-telegram-chats',
  kind: 'telegram',
  category: 'read',
  summary: 'Lists chats, most recent first.',
  title: 'List Telegram chats',
  description:
    'List synced Telegram chats — private chats, groups, supergroups and channels — '
    + 'most recently active first, with the `chatId` needed by the other Telegram tools. '
    + 'A `chatId` is a string of digits (negative for groups and channels); always pass '
    + 'it back as a string. If this connector is scoped to specific chats, only those are '
    + 'listed. This answers one page: when `hasMore` is true there are more chats, so walk '
    + '`nextPage` before concluding a chat does not exist. Each chat carries `history`: '
    + 'when `history.complete` is false, older messages in that chat were not synced. A '
    + 'chat with `migratedTo` is a group that was upgraded; its newer messages are in the '
    + 'chat that names. unreadCount is live Telegram metadata as of unreadCountAsOf; '
    + 'if unavailable, only unreadCountSnapshot is returned and current state is unknown. '
    + 'Use get-telegram-read-status to verify each forum topic separately.',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    limit: z.number().int().min(1).max(200).default(100).describe('How many chats to return in this page'),
    page: z.number().int().min(1).default(1).describe('1-based page, most recently active first. Walk this up while `hasMore` is true.'),
  },
  handler: async ({ limit, page }) => {
    const { instance, scope } = useMcpAuth()

    const { chats, hasMore } = await listTelegramChats(instance, {
      take: limit,
      skip: (page - 1) * limit,
      allowedChatIds: scopedTelegramChatIds(scope),
    })

    // Never present a stored badge as current Telegram state. Only approved IDs
    // from this SQL page reach the bridge, in one metadata-only API request.
    let live: Awaited<ReturnType<ReturnType<typeof useTelegramBridge>['readStates']>> = []
    if (chats.length) {
      try { live = await useTelegramBridge().readStates(chats.map(chat => chat.chatId)) }
      catch { /* Fail closed: retain a labeled snapshot, not a false live zero. */ }
    }
    const states = new Map(live.map(state => [state.chatId, state]))
    const context = await telegramChatContexts(useMcpAuth(), chats)
    const verifiedChats = chats.map(chat => {
      const state = states.get(chat.chatId)
      const { unreadCount: snapshot, ...chatRest } = chat
      const saved = context.get(chat.chatId) as { profile?: unknown, revision?: number, updatedAt?: string, guidance?: { attention: string, classification: string, needsReview: boolean, readPolicy: string } } | undefined
      const rest = { ...chatRest, ...(saved?.profile ? { chatContext: { profile: saved.profile, revision: saved.revision, updatedAt: saved.updatedAt, attention: saved.guidance?.attention, classification: saved.guidance?.classification, needsReview: saved.guidance?.needsReview, readPolicy: saved.guidance?.readPolicy } } : {}) }
      return state && state.unreadCount !== undefined && !state.error
        ? { ...rest, unreadCount: state.unreadCount, markedUnread: state.markedUnread,
            unreadCountSource: 'telegram_live', unreadCountAsOf: state.asOf }
        : { ...rest, unreadCountSnapshot: snapshot, unreadCountSource: 'unavailable',
            unreadStatusError: 'Current unread count unknown; stored count is only a snapshot.' }
    })
    return {
      page,
      count: chats.length,
      hasMore,
      ...(hasMore && {
        nextPage: page + 1,
        note: 'This is one page of chats, most recently active first, and there are more. '
          + 'Do not tell the user these are all their chats; call list-telegram-chats again '
          + `with page: ${page + 1}, or use search-telegram-messages to find a chat by what was said in it.`,
      }),
      chats: verifiedChats,
    }
  },
})
