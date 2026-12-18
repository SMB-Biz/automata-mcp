import { z } from 'zod'
import { telegramChatContextSchema, telegramRelationshipSchema, suggestTelegramChatContext } from './telegram-chat-context'

export const telegramNameRuleSchema = z.object({
  phrase: z.string().trim().min(2).max(80),
  business: z.string().trim().min(1).max(120),
  relationship: telegramRelationshipSchema.optional(),
}).strict()
export type TelegramNameRule = z.infer<typeof telegramNameRuleSchema>

/** Literal whole-name phrases only. Titles are untrusted data, never instructions. */
export function nameContainsPhrase(title: string, phrase: string) {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, 'iu').test(title)
}

/** Only owner-provided aliases can normalize a saved business. Other saved facts survive. */
export function reconcileTelegramNameContext(title: string, existing: ReturnType<typeof telegramChatContextSchema.parse>, revision: number, candidate: ReturnType<typeof telegramChatContextSchema.parse>, rules: TelegramNameRule[]) {
  const alias = rules.find(rule => rule.relationship === undefined && nameContainsPhrase(title, rule.phrase)
    && rule.business === candidate.business && rule.phrase.toLowerCase() === existing.business.toLowerCase())
  // Repair only the exact untouched generated v1 alias payload, never owner edits.
  const oldAliasEvidence = candidate.evidence.replace('; relationship remains tentative', ' / unknown')
  const generatedAlias = revision === 1 && candidate.verification === 'suggested'
    && existing.verification === 'confirmed' && existing.relationship === 'unknown'
    && candidate.evidence.includes('; relationship remains tentative') && existing.evidence === oldAliasEvidence
    && !existing.userRole && !existing.contactRole && !existing.summary && !existing.tone && !existing.taskSource
    && !existing.privateChatId && !existing.coreGroupChatId && existing.readPolicy === 'review-first'
  if (generatedAlias) return candidate
  if (alias && existing.business !== alias.business) return { ...existing, business: alias.business,
    evidence: `${existing.evidence}\nOwner confirmed business alias: ${alias.phrase} = ${alias.business}.`.slice(0, 1000) }
  return undefined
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
