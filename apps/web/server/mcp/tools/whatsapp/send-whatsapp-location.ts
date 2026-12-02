import { z } from 'zod'

/** Write tool: one map pin. Same recipient rules and checks as `send-text-message` (`sendWhatsApp`). */
export default defineKindTool({
  name: 'send-whatsapp-location',
  kind: 'whatsapp',
  title: 'Send WhatsApp location',
  description:
    'Send a map pin from the connected WhatsApp account. Recipient rules are those of send-text-message: pass a '
    + 'chat\'s `jid` exactly as returned, and never strip an `@lid` suffix. The account must be in the `open` '
    + 'state. A location cannot be unsent once delivered.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    number: z.string().min(1).describe('Recipient: a chat\'s full jid exactly as list-chats or read-messages return it, or, for someone with no existing chat, a phone number in international format, digits only, e.g. 5511999999999'),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    name: z.string().min(1).max(200).describe('Name of the place'),
    address: z.string().min(1).max(500),
  },
  handler: ({ number, latitude, longitude, name, address }) =>
    sendWhatsApp('/message/sendLocation', number, { number, latitude, longitude, name, address }),
})
