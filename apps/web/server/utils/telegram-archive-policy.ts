/** Explicit exclusions survive renames; name checks exclude ambiguous Eve identities too. */
const EXCLUDED = new Set(['-1003993837947', '8823726988'])
export function archiveChatAllowed(chat: { chatId: string, title?: string | null, username?: string | null }, consented: string[]) {
  if (!consented.includes(chat.chatId) || EXCLUDED.has(chat.chatId)) return false
  return ![chat.title, chat.username].some(s => s && (/^eve/i.test(s) || /(?:^|[^a-z])eve(?:e|ai|bot)?(?:[^a-z]|$)/i.test(s)))
}
export function archiveCanReserve(used: number, bytes: number, limit: number) {
  return [used, bytes, limit].every(Number.isSafeInteger) && used >= 0 && bytes > 0 && limit > 0 && limit <= 10_000_000_000 && bytes <= limit - used
}
