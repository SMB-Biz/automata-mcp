import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
const service = 'src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts';
let source = readFileSync(service, 'utf8');
const method = '  public async markMessageAsRead(data: ReadMessageDto) {';
if (source.split(method).length !== 2) throw Error('Unexpected pinned upstream read method');
source = "import { boundedRead } from './helpful-bounded-read';\n" + source.replace(method, method + `
    if ((data as any).helpfulBoundedReview) {
      const input = data as any;
      return boundedRead(input.readMessages, input.reviewDigest, {
        prefix: async (jid, limit) => this.prismaRepository.$queryRaw<any[]>(Prisma.sql\`
          WITH dedup AS (
            SELECT DISTINCT ON (key->>'id') key, message, "messageTimestamp", status
            FROM "Message" WHERE "instanceId" = \${this.instance.id} AND key->>'remoteJid' = \${jid}
              AND COALESCE((key->>'fromMe')::boolean, false) = false
            ORDER BY key->>'id', CASE WHEN status IN ('READ','PLAYED') THEN 0 ELSE 1 END, "messageTimestamp" DESC, id DESC
          ) SELECT key, message, "messageTimestamp" FROM dedup WHERE status = 'DELIVERY_ACK'
          ORDER BY "messageTimestamp" ASC, key->>'id' ASC LIMIT \${limit}
        \`),
        read: async (keys) => this.client.readMessages(keys),
        modify: async (last, jid) => this.client.chatModify({ markRead: true, lastMessages: [last] }, jid),
        acknowledge: async (jid, ids) => {
          await this.prismaRepository.message.updateMany({
            where: { instanceId: this.instance.id, AND: [
              { key: { path: ['remoteJid'], equals: jid } },
              { key: { path: ['fromMe'], equals: false } },
              { OR: ids.map((id) => ({ key: { path: ['id'], equals: id } })) },
            ] }, data: { status: 'READ' },
          });
          await this.updateChatUnreadMessages(jid);
        },
      }).catch((error) => {
        const safe = /^bounded_read_[a-z_]+$/.test(error.message) ? error.message : 'bounded_read_validation_failed';
        console.warn(JSON.stringify({ event: 'helpful_bounded_read_refused', code: safe }));
        throw new BadRequestException(safe);
      });
    }
`);
writeFileSync(service, source);
copyFileSync('/helpful/bounded-read.ts', 'src/api/integrations/channel/whatsapp/helpful-bounded-read.ts');
const route = 'src/api/routes/chat.router.ts';
source = readFileSync(route, 'utf8');
const anchor = "      .post(this.routerPath('markMessageAsRead'),";
if (source.split(anchor).length !== 2) throw Error('Unexpected pinned upstream router');
source = source.replace(anchor, `      .post(this.routerPath('markMessageAsReadBounded'), ...guards, instanceSocketGuard, async (req, res) => {
        const response = await this.dataValidate<ReadMessageDto>({
          request: req, schema: null, ClassRef: ReadMessageDto,
          execute: (instance, data) => chatController.readMessage(instance, Object.assign(data, { helpfulBoundedReview: true })),
        });
        return res.status(HttpStatus.CREATED).json(response);
      })
` + anchor);
writeFileSync(route, source);
