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
const { busy, run } = useApiAction()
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
      <div class="grid gap-3 sm:grid-cols-2">
        <label class="space-y-1">Business<Input v-model="profile.business" maxlength="120" /></label>
        <label class="space-y-1">Relationship<select aria-label="Relationship" v-model="profile.relationship" class="block w-full rounded border p-2"><option v-for="value in ['unknown', 'partner', 'team', 'client', 'vendor', 'personal', 'bot']" :key="value">{{ value }}</option></select></label>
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
