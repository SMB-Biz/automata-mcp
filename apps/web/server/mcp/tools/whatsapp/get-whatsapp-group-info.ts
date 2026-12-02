import { z } from 'zod'

interface GroupParticipant { id: string, admin?: string | null, phoneNumber?: string }

/**
 * Read tool: one group's details and members, live from WhatsApp
 * (`GET /group/findGroupInfos`, one `groupMetadata`). Members are named from
 * the account's contacts where it knows them, as everywhere else; an unnamed
 * member keeps only its id. `expensive`: every call is a live query to
 * WhatsApp, the same one the background group lookups pace (whatsapp-groups.ts).
 */
export default defineKindTool({
  name: 'get-whatsapp-group-info',
  kind: 'whatsapp',
  title: 'Get WhatsApp group info',
  expensive: true,
  description:
    'Get a WhatsApp group\'s details live from WhatsApp: subject, description, owner, creation date, whether '
    + 'only admins can send or edit settings, and every member with their admin role and, where the account '
    + 'knows it, their name. Pass a group `jid` (ending in `@g.us`) exactly as list-chats returns it. A member id '
    + 'ending in `@lid` is a privacy alias, not a phone number. The account must be in the `open` state.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    jid: z.string().regex(/^[\d-]+@g\.us$/, 'a group jid ending in @g.us').describe('Group identifier from list-chats, exactly as returned'),
  },
  handler: async ({ jid }) => {
    const { instance, scope } = useMcpAuth()
    assertChatAllowed(scope, jid)
    const evolution = useEvolutionClient()
    const [group, contacts] = await Promise.all([
      evolution<Record<string, unknown> & { participants?: GroupParticipant[] }>(
        `/group/findGroupInfos/${encodeURIComponent(instance.name)}?groupJid=${encodeURIComponent(jid)}`,
        { timeout: 30_000 },
      ),
      // Names are a nicety: a group without them still answers.
      contactDirectory(instance, evolution).catch(() => undefined),
    ])
    const names = contactsToDirectory(contacts)
    const isoFrom = (seconds: unknown) => typeof seconds === 'number' ? new Date(seconds * 1000).toISOString() : undefined
    return {
      jid,
      subject: group.subject,
      description: group.desc,
      owner: group.owner,
      createdAt: isoFrom(group.creation),
      subjectChangedAt: isoFrom(group.subjectTime),
      onlyAdminsCanSend: group.announce,
      onlyAdminsCanEditSettings: group.restrict,
      isCommunity: group.isCommunity,
      linkedParent: group.linkedParent,
      size: group.size,
      participants: (group.participants ?? []).map((member) => {
        const name = names.get(localPartOf(member.id))
        return {
          jid: member.id,
          ...(member.phoneNumber && { phoneNumber: member.phoneNumber }),
          ...(name && { name }),
          ...(member.admin && { admin: member.admin }),
        }
      }),
    }
  },
})
