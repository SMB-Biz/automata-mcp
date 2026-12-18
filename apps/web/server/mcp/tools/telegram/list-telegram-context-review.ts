import { z } from 'zod'
import { listTelegramContextReview } from '~~/server/utils/telegram-context-review'
export default defineKindTool({
  name: 'list-telegram-context-review', kind: 'telegram', category: 'read',
  title: 'List Telegram context review queue', summary: 'Lists tentative profiles needing history review or owner clarification.',
  description: 'Read the durable, scoped tentative-context queue without a live unread scan. lane review returns unreviewed/partial profiles in recent-activity order; lane questions returns saved owner questions. Review active unread/business chats first, then rotate through this queue and save bounded evidence via save-telegram-context-review if permitted. Do not repeatedly stop at unchanged holds, infer unread state from this list, count a sample as full history, touch Eve, or send. Owner-confirmed profiles are excluded from AI changes. If a write action is not granted, report proposals as unsaved rather than claiming persistence.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { lane: z.enum(['review', 'questions']).default('review'), limit: z.number().int().min(1).max(20).default(5) },
  handler: async ({ lane, limit }) => await listTelegramContextReview(useMcpAuth(), lane, limit),
})
