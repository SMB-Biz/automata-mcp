import { z } from 'zod'
import { telegramChatContextSchema, suggestTelegramChatContext } from './telegram-chat-context'

export const telegramNameRuleSchema = z.object({
  phrase: z.string().trim().min(2).max(80),
  business: z.string().trim().min(1).max(120),
  relationship: telegramChatContextSchema.shape.relationship.optional(),
}).strict()
export type TelegramNameRule = z.infer<typeof telegramNameRuleSchema>

/** Literal whole-name phrases only. Titles are untrusted data, never instructions. */
export function nameContainsPhrase(title: string, phrase: string) {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, 'iu').test(title)
}

export function classifyTelegramChatName(title = '', type = '', rules: TelegramNameRule[] = []) {
  const matches = rules.filter(rule => nameContainsPhrase(title, rule.phrase))
  const distinct = new Set(matches.map(rule => JSON.stringify([rule.business, rule.relationship])))
  if (matches.length && distinct.size === 1) {
    const rule = matches[0]!
    return telegramChatContextSchema.parse({ ...suggestTelegramChatContext(title, type),
      verification: rule.relationship === undefined ? 'suggested' : 'confirmed', business: rule.business,
      ...(rule.relationship === undefined ? {} : { relationship: rule.relationship }), readPolicy: 'review-first',
      evidence: `Owner-confirmed name rule: titles containing “${rule.phrase}” identify business ${rule.business}${rule.relationship === undefined ? '; relationship remains tentative' : ` / ${rule.relationship}`}. Roles, current obligations and routing are not established by this rule.`,
    })
  }
  const hint = suggestTelegramChatContext(title, type)
  const brands = ['Content Crusaders', 'Crypto Crusaders', 'Crush Circle', 'Crusaders Academy', 'OperatorAI', 'Operator AI', 'NoBS', 'BTCC', 'WEEX', 'BloFin', 'Bitunix', 'Tangem', 'Agentio', 'TMT.AI', 'LeveX']
    .filter(name => nameContainsPhrase(title, name))
  return telegramChatContextSchema.parse({ ...hint, verification: 'suggested',
    business: brands.length === 1 ? brands[0] : '',
    evidence: matches.length && distinct.size > 1
      ? 'Conflicting owner name rules. Ask the owner; no rule was applied.'
      : 'Name/type suggestion only. Ask the owner about business, relationship, roles and priority; no message history was analyzed by this pass.',
    summary: !hint && !brands.length ? 'Unclassified: ask the owner rather than guessing who this chat is with.' : '',
  })
}
