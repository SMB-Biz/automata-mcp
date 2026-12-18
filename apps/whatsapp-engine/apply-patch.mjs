import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
const service = 'src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts';
let source = readFileSync(service, 'utf8');
const method = '  public async markMessageAsRead(data: ReadMessageDto) {';
if (source.split(method).length !== 2) throw Error('Unexpected pinned upstream read method');
source = "import { boundedRead } from './helpful-bounded-read';\nimport { helpfulStateLogger } from './helpful-app-state-log';\n" + source.replace(method, method + `
    if ((data as any).helpfulReadStates) {
      const jids = (data as any).jids;
      if (!Array.isArray(jids) || !jids.length || jids.length > 100 || jids.some((jid) => typeof jid !== 'string' || jid.length > 200)) {
        throw new BadRequestException('Expected 1-100 exact chat identifiers');
      }
      const rows = await this.prismaRepository.chat.findMany({
        where: { instanceId: this.instance.id, remoteJid: { in: jids } },
        select: { remoteJid: true, unreadMessages: true, markedAsUnread: true },
      });
      const byJid = new Map(rows.map((row) => [row.remoteJid, row]));
      return { asOf: new Date().toISOString(), states: jids.map((jid) => {
        const row = byJid.get(jid);
        return row ? { jid, unreadCount: row.unreadMessages, markedUnread: row.markedAsUnread } : { jid, error: 'state_unavailable' };
      }) };
    }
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
        modify: async (last, jid) => {
          try { return await this.client.chatModify({ markRead: true, lastMessages: [last] }, jid); }
          catch (error) {
            if (/app-state collection is not synchronized/.test(String(error?.message))) {
              await (this.client as any).helpfulRepairReadState(this.client.sendPeerDataOperationMessage);
            }
            throw error;
          }
        },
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
if (source.split('logger: P({ level: this.logBaileys }),').length !== 2) throw Error('Unexpected pinned socket logger');
source = source.replace('logger: P({ level: this.logBaileys }),', 'logger: helpfulStateLogger(P({ level: this.logBaileys })),');
writeFileSync(service, source);
copyFileSync('/helpful/bounded-read.ts', 'src/api/integrations/channel/whatsapp/helpful-bounded-read.ts');
copyFileSync('/helpful/app-state-log.ts', 'src/api/integrations/channel/whatsapp/helpful-app-state-log.ts');
const route = 'src/api/routes/chat.router.ts';
source = readFileSync(route, 'utf8');
const anchor = "      .post(this.routerPath('markMessageAsRead'),";
if (source.split(anchor).length !== 2) throw Error('Unexpected pinned upstream router');
source = source.replace(anchor, `      .post(this.routerPath('readStatesBounded'), ...guards, async (req, res) => {
        const response = await this.dataValidate<ReadMessageDto>({
          request: req, schema: null, ClassRef: ReadMessageDto,
          execute: (instance, data) => chatController.readMessage(instance, Object.assign(data, { helpfulReadStates: true })),
        });
        return res.status(HttpStatus.OK).json(response);
      })
      .post(this.routerPath('markMessageAsReadBounded'), ...guards, instanceSocketGuard, async (req, res) => {
        const response = await this.dataValidate<ReadMessageDto>({
          request: req, schema: null, ClassRef: ReadMessageDto,
          execute: (instance, data) => chatController.readMessage(instance, Object.assign(data, { helpfulBoundedReview: true })),
        });
        return res.status(HttpStatus.CREATED).json(response);
      })
` + anchor);
writeFileSync(route, source);

// Protobuf JSON serializes bytes to base64. create() only assigns properties;
// fromObject() actually restores byte fields when loading a persisted session.
const authStore = 'src/utils/use-multi-file-auth-state-prisma.ts';
source = readFileSync(authStore, 'utf8');
const createKey = 'value = proto.Message.AppStateSyncKeyData.create(value);';
if (source.split(createKey).length !== 2) throw Error('Unexpected pinned app-state auth-store decoder');
source = source.replace(createKey, 'value = proto.Message.AppStateSyncKeyData.fromObject(value);');
writeFileSync(authStore, source);
