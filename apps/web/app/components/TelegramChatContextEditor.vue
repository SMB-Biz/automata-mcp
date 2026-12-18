<script setup lang="ts">
import { telegramChatContextSchema } from '#shared/telegram-chat-context'
import type { TelegramChatContext } from '#shared/telegram-chat-context'
const props = defineProps<{ instanceId: string }>()
const query = ref('')
const matches = ref<Array<{ jid: string, name: string }>>([])
const hasMore = ref(false)
const selected = ref('')
const title = ref('')
const revision = ref(0)
const profile = ref<TelegramChatContext>(telegramChatContextSchema.parse({}))
const loaded = ref(false)
const leaveWarning = ref('')
const classifying = ref(false)
const classifyOffset = ref(0)
const classifyTotal = ref(0)
const classifySaved = ref(0)
const classifyConfirmed = ref(0)
const classifyUnresolved = ref(0)
const classifyPreserved = ref(0)
const classifyUpdated = ref(0)
const currentConfirmed = ref(0)
const currentTentative = ref(0)
const rulePhrase = ref('')
const ruleBusiness = ref('')
const ruleRelationship = ref<TelegramChatContext['relationship']>('x-business')
const businessAliases = ref('')
const questions = ref<Array<{ chatId: string, title: string, business: string, relationship: string }>>([])
const { busy, run } = useApiAction()
async function classifyNames() {
  classifying.value = true
  try {
    await run(async () => {
      const aliases = businessAliases.value.split('\n').filter(line => line.trim()).map(line => {
        const parts = line.split('=')
        if (parts.length !== 2 || !parts[0]?.trim() || !parts[1]?.trim()) throw new Error('Use one name = business per line.')
        return { phrase: parts[0].trim(), business: parts[1].trim() }
      })
      let more = true
      while (more && classifying.value) {
        const result = await $fetch<{ nextOffset: number, total: number, hasMore: boolean, saved: number, confirmed: number, preserved: number, unresolved: number, updated: number, currentConfirmed: number, currentTentative: number, questions: typeof questions.value }>(`/api/instances/${props.instanceId}/chat-context/classify`, {
          method: 'POST', body: { offset: classifyOffset.value, rules: [...aliases, ...(rulePhrase.value.trim() && ruleBusiness.value.trim()
            ? [{ phrase: rulePhrase.value, business: ruleBusiness.value, relationship: ruleRelationship.value }] : [])] },
        })
        classifyOffset.value = result.nextOffset
        classifyTotal.value = result.total
        classifySaved.value += result.saved
        classifyConfirmed.value += result.confirmed
        classifyPreserved.value += result.preserved
        classifyUnresolved.value += result.unresolved
        classifyUpdated.value += result.updated
        currentConfirmed.value += result.currentConfirmed
        currentTentative.value += result.currentTentative
        questions.value = [...questions.value, ...result.questions].slice(0, 10)
        more = result.hasMore
      }
    }, { failure: 'Could not finish name classification. Resume to continue; saved profiles are preserved.', success: 'Name classification saved. Tentative labels still need your review.' })
  }
  finally { classifying.value = false }
}
async function search() {
  await run(async () => {
    const result = await $fetch<{ chats: Array<{ jid: string, name: string }>, hasMore: boolean }>(`/api/instances/${props.instanceId}/chats`, { query: { q: query.value, limit: 30, page: 1 } })
    matches.value = result.chats
    hasMore.value = result.hasMore
  }, { failure: 'Could not find chats' })
}
async function load(chatId: string) {
  loaded.value = false
  await run(async () => {
    const result = await $fetch<{ chatId: string, title?: string, profile: TelegramChatContext, revision: number, leave: { warning: string } }>(`/api/instances/${props.instanceId}/chat-context`, { query: { chatId } })
    selected.value = result.chatId
    title.value = result.title ?? result.chatId
    profile.value = telegramChatContextSchema.parse(result.profile)
    revision.value = result.revision
    leaveWarning.value = result.leave.warning
    loaded.value = true
  }, { failure: 'Could not load chat context' })
}
async function save() {
  await run(async () => {
    const result = await $fetch<{ revision: number }>(`/api/instances/${props.instanceId}/chat-context`, { method: 'PUT', body: { chatId: selected.value, profile: profile.value, expectedRevision: revision.value } })
    revision.value = result.revision
  }, { failure: 'Could not save chat context', success: 'Chat context saved for Ani' })
}
</script>

<template>
  <section class="space-y-4 rounded-lg border p-4">
    <h2 class="font-heading text-lg font-semibold">Chat context for Ani</h2>
    <p class="text-sm text-muted-foreground">Save who this chat is with, your role and what deserves attention. Educated guesses stay tentative until confirmed. These notes never grant consent, sending or read permissions.</p>
    <div class="space-y-3 rounded border p-3">
      <h3 class="font-medium">Label approved chats by name</h3>
      <p class="text-sm text-muted-foreground">Save tentative business and relationship hints for all approved chats. Owner business aliases may rename a saved business; other saved facts and Eve exclusions are preserved. This does not read message history or mark messages read. Unknown people stay unknown until you confirm.</p>
      <div class="grid gap-3 sm:grid-cols-3">
        <label>Name contains (optional owner rule)<Input v-model="rulePhrase" aria-label="Owner rule name contains" :disabled="busy" maxlength="80" /></label>
        <label>Confirmed business<Input v-model="ruleBusiness" aria-label="Owner rule business" :disabled="busy" maxlength="120" /></label>
        <label>Confirmed relationship<select v-model="ruleRelationship" aria-label="Owner rule relationship" :disabled="busy" class="block w-full rounded border p-2"><option v-for="value in ['unknown', 'partner', 'team', 'client', 'vendor', 'personal', 'bot', 'x-business']" :key="value">{{ value }}</option></select></label>
      </div>
      <p class="text-sm">A filled name rule confirms only that business and relationship. “x-business” means former business; it never authorizes leaving, ignoring obligations or clearing messages.</p>
      <label class="block">Other confirmed business names (optional)<textarea v-model="businessAliases" aria-label="Confirmed business name aliases" :disabled="busy" rows="4" maxlength="2000" placeholder="One name = business per line" class="block w-full rounded border bg-background p-2" /></label>
      <p class="text-sm">Business aliases confirm only the business. Relationships and roles remain tentative. Do not add ambiguous abbreviations without checking the conversation.</p>
      <Button :disabled="busy || Boolean(rulePhrase.trim()) !== Boolean(ruleBusiness.trim())" @click="classifyNames">{{ classifyOffset ? 'Resume approved-chat labels' : 'Save approved-chat name labels' }}</Button>
      <Button v-if="classifying" variant="outline" @click="classifying = false">Pause after this batch</Button>
      <p v-if="classifyTotal" role="status">Checked {{ classifyOffset }} / {{ classifyTotal }} approved IDs. Saved {{ classifySaved }}: {{ classifyConfirmed }} owner-rule labels, {{ classifyUnresolved }} tentative/unknown; {{ classifyPreserved }} existing profiles preserved.</p>
      <p v-if="classifyTotal" role="status">Current processed profiles: {{ currentConfirmed }} confirmed, {{ currentTentative }} tentative/unknown. {{ classifyUpdated }} owner-alias or untouched generated-label corrections.</p>
      <p v-if="questions.length" class="text-sm">First names needing your review (select one to confirm or correct):</p>
      <div class="flex flex-wrap gap-2"><Button v-for="item in questions" :key="item.chatId" variant="outline" :disabled="busy" @click="load(item.chatId)">{{ item.title }} · {{ item.business || 'business unknown' }} · {{ item.relationship }}</Button></div>
    </div>
    <form class="flex gap-2" @submit.prevent="search">
      <Input v-model="query" aria-label="Find a chat for context" placeholder="Find a person or business" maxlength="120" />
      <Button type="submit" :disabled="busy">Find chats</Button>
    </form>
    <div class="flex flex-wrap gap-2">
      <Button v-for="chat in matches" :key="chat.jid" variant="outline" :disabled="busy" @click="load(chat.jid)">{{ chat.name }}</Button>
    </div>
    <p v-if="hasMore" class="text-sm">More matches exist. Narrow the name to find your chat.</p>
    <form v-if="loaded" class="space-y-3" @submit.prevent="save">
      <h3 class="font-medium">{{ title }} · {{ selected }}</h3>
      <div v-if="profile.historyReview" class="space-y-2 rounded border p-3 text-sm">
        <p>History review from Ani: {{ profile.historyReview.status }} · {{ profile.historyReview.reviewedAt }}. This is tentative interpretation, not owner confirmation or full-history coverage.</p>
        <p v-if="profile.historyReview.question">Question for you: {{ profile.historyReview.question }}</p>
        <p>Coverage limits: {{ profile.historyReview.coverage.limitation }} <span v-if="profile.historyReview.coverage.hasMore">More history remains.</span></p>
        <ul><li v-for="item in profile.historyReview.evidence" :key="item.messageId">Message {{ item.messageId }} · {{ item.timestamp }}: {{ item.note }}</li></ul>
      </div>
      <div class="grid gap-3 sm:grid-cols-2">
        <label class="space-y-1">Business<Input v-model="profile.business" maxlength="120" /></label>
        <label class="space-y-1">Relationship<select aria-label="Relationship" v-model="profile.relationship" class="block w-full rounded border p-2"><option v-for="value in ['unknown', 'partner', 'team', 'client', 'vendor', 'personal', 'bot', 'x-business']" :key="value">{{ value }}</option></select></label>
        <label class="space-y-1">Your role<Input v-model="profile.userRole" maxlength="160" /></label>
        <label class="space-y-1">Their role<Input v-model="profile.contactRole" maxlength="160" /></label>
        <label class="space-y-1">Priority<select aria-label="Priority" v-model="profile.priority" class="block w-full rounded border p-2"><option v-for="value in ['normal', 'important', 'critical']" :key="value">{{ value }}</option></select></label>
        <label class="space-y-1">Read preference<select aria-label="Read preference" v-model="profile.readPolicy" class="block w-full rounded border p-2"><option value="review-first">Review before deciding</option><option value="keep-unread">Keep unread for follow-up</option><option value="routine-after-review">Routine: clear only after review and authorization</option></select></label>
        <label class="space-y-1">Reply tone<Input v-model="profile.tone" maxlength="400" /></label>
        <label class="space-y-1">Task system to check<Input v-model="profile.taskSource" placeholder="For example, Skynet" maxlength="160" /></label>
        <label class="space-y-1">Private follow-up chat ID (optional)<Input v-model="profile.privateChatId" placeholder="Leave blank if uncertain" /></label>
        <label class="space-y-1">Core group chat ID (optional)<Input v-model="profile.coreGroupChatId" placeholder="Leave blank if uncertain" /></label>
      </div>
      <label class="block space-y-1">Context summary<textarea v-model="profile.summary" aria-label="Context summary" maxlength="2000" rows="4" class="block w-full rounded border bg-background p-2" /></label>
      <label class="block space-y-1">Evidence and uncertainties<textarea v-model="profile.evidence" aria-label="Evidence and uncertainties" maxlength="1000" rows="3" class="block w-full rounded border bg-background p-2" /></label>
      <label class="block space-y-1">Verification<select aria-label="Verification" v-model="profile.verification" class="block w-full rounded border p-2"><option value="suggested">Tentative — ask me when uncertain</option><option value="confirmed">I confirm these facts</option></select></label>
      <p class="text-sm text-muted-foreground">Ani should keep blockers, unanswered questions and decisions needing you for follow-up. A routine chat label never clears messages automatically. She must ask whether a reminder belongs privately or in the core group, and obtain sending approval.</p>
      <Button type="submit" :disabled="busy">Save chat context</Button>
      <p class="text-sm text-muted-foreground">{{ leaveWarning }} Mute and archive in Telegram if you want quiet without leaving. This screen does not leave any chats.</p>
    </form>
  </section>
</template>
