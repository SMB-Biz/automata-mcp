import { z } from 'zod'

/** Write tool: one poll. Same recipient rules and checks as `send-text-message` (`sendWhatsApp`). */
export default defineKindTool({
  name: 'send-whatsapp-poll',
  kind: 'whatsapp',
  title: 'Send WhatsApp poll',
  description:
    'Send a poll from the connected WhatsApp account. Recipient rules are those of send-text-message: pass a '
    + 'chat\'s `jid` exactly as returned, and never strip an `@lid` suffix. Votes are end-to-end encrypted and '
    + 'cannot be read back here. The account must be in the `open` state. A poll cannot be unsent once delivered.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    number: z.string().min(1).describe('Recipient: a chat\'s full jid exactly as list-chats or read-messages return it, or, for someone with no existing chat, a phone number in international format, digits only, e.g. 5511999999999'),
    question: z.string().min(1).max(255),
    options: z.array(z.string().min(1).max(100)).min(2).max(10).describe('2 to 10 distinct answers'),
    selectableCount: z.number().int().min(0).max(10).default(1).describe('How many answers a voter may pick; 0 means any number'),
  },
  handler: ({ number, question, options, selectableCount }) =>
    sendWhatsApp('/message/sendPoll', number, { number, name: question, values: options, selectableCount }),
})
