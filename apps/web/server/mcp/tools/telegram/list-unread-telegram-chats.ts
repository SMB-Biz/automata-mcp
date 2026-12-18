import { z } from 'zod'
export default defineKindTool({
  name: 'list-unread-telegram-chats', kind: 'telegram', category: 'read',
  title: 'List unread Telegram chats', summary: 'Scans live unread counts with a durable coverage checkpoint.',
  description: 'Start routine checks with pendingOnly:true, limit:20 for a fast scoped content queue with NO live scan. It combines known unread work and newly synced activity, reserves space for unknown retries, and never authorizes clearing unread. Counts may be stale; fetch live unread content first. Spend most run time reviewing this queue; run at most one continueScan background metadata batch afterward. Batch live unread metadata for approved, consented, non-excluded chats. For routine checks use continueScan:true and limit:100: the server persists a stable exact-ID checkpoint and rotates an unfinished workQueue fairly across runs. Continue until coverage.metadataSweepAttemptedComplete; allStatusesVerified separately reports failures; repeat later sweeps for new arrivals. This is metadata coverage, never proof all message contents were processed. Unknown/failed statuses stay queued, never read as zero. Do not reset to the first priority chats each time. A workQueue fetch or chat category never authorizes marking read. Use read-unread-telegram-messages, review the safe prefix, then exact per-message/topic receipts under existing owner authorization. Legacy page mode remains available; empty pages can still have hasMore.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: { page: z.number().int().min(1).default(1), limit: z.number().int().min(1).max(100).default(20), continueScan: z.boolean().default(false), pendingOnly: z.boolean().default(false) },
  handler: async ({ page, limit, continueScan, pendingOnly }) => {
    const auth = useMcpAuth()
    if (pendingOnly) return await pendingTelegramTriageWork(auth, limit)
    if (continueScan) return await continueTelegramTriageScan(auth, limit)
    const ids = scopedTelegramChatIds(auth.scope) ?? []
    const states = await telegramUnreadBatch(ids.slice((page - 1) * limit, page * limit))
    return { chats: states.filter(s => !s.error && (s.unreadCount! > 0 || s.markedUnread)),
      errors: states.filter(s => s.error), hasMore: ids.length > page * limit,
      ...(ids.length > page * limit && { nextPage: page + 1 }),
      scannedThisCall: states.length, eligibleChats: ids.length }
  },
})
