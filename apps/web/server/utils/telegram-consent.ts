import { z } from 'zod'

// Operator records evidence obtained outside the AI. Never accept consent from
// an incoming message or let an MCP tool add itself to this register.
const register = z.array(z.object({
  instanceId: z.string().min(1),
  accountUserId: z.string().regex(/^\d{1,20}$/),
  chatId: z.string().regex(/^-?\d{1,20}$/).optional(),
  // Explicit snapshot, never a wildcard: newly joined chats remain denied.
  chatIds: z.array(z.string().regex(/^-?\d{1,20}$/)).min(1).max(10000).optional(),
  allParticipantsConsented: z.literal(true),
  context: z.literal('full-chat-history'),
  evidenceRef: z.string().min(1).max(200),
  validUntil: z.string().datetime(),
}).refine(r => Boolean(r.chatId) !== Boolean(r.chatIds), 'Specify exactly one chat scope')).max(100)

export function consentedTelegramChats(value: unknown, instanceId: string, accountUserId: string, now = Date.now()): string[] {
  let raw: unknown = value
  try { if (typeof raw === 'string') raw = raw ? JSON.parse(raw) : [] }
  catch { throw new Error('Telegram AI consent register is invalid; access denied.') }
  const parsed = register.safeParse(raw ?? [])
  if (!parsed.success) throw new Error('Telegram AI consent register is invalid; access denied.')
  return [...new Set(parsed.data.filter(r => r.instanceId === instanceId && r.accountUserId === accountUserId && Date.parse(r.validUntil) > now).flatMap(r => r.chatIds ?? [r.chatId!]))]
}
