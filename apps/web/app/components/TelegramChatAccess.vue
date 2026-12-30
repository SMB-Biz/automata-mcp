<script setup lang="ts">
const props = defineProps<{ instanceId: string }>()
const { isAdmin } = useSession()
type Candidate = { id: string, title: string, members: number | null, eligible: boolean }
type Directory = { account: string, configured: number, nextExpiry: string | null, total: number, pending: Candidate[],
  grants: Array<{ chat_id: string, title: string, expiry: string, active: boolean }> }
const data = ref<Directory>()
const selected = ref<Candidate>()
const search = ref('')
const filter = ref('')
const offset = ref(0)
const evidence = ref('')
const until = ref('')
const confirmed = ref(false)
const busy = ref(false)
const warning = ref('')
const checked = ref('')
const url = `/api/instances/${props.instanceId}/telegram/access`
let timer: ReturnType<typeof setInterval> | undefined
async function refresh(skip = offset.value, query = filter.value) {
  if (busy.value || !isAdmin.value || selected.value) return
  busy.value = true
  try {
    data.value = await $fetch<Directory>(url, { query: { skip, q: query } })
    offset.value = skip
    filter.value = query
    checked.value = new Date().toLocaleTimeString()
    warning.value = ''
  }
  catch { warning.value = 'Could not refresh. Review unavailable until the next successful check.' }
  finally { busy.value = false }
}
function review(item?: Candidate) {
  evidence.value = until.value = ''
  confirmed.value = false
  selected.value = item
}
async function decide(id: string, revoke = false) {
  if (busy.value || !data.value) return
  if (revoke && !window.confirm('Revoke this additional consent record for chat ' + id + '?')) return
  busy.value = true
  try {
    const body = revoke ? { action: 'revoke', id } : {
      action: 'grant', id, title: selected.value?.title, members: selected.value?.members,
      allParticipantsConsented: confirmed.value, evidence: evidence.value, until: new Date(until.value).toISOString(),
    }
    await $fetch(url, { method: 'POST', body: { ...body, account: data.value.account } })
    review()
  }
  catch { warning.value = 'Decision unverified. Cancel and refresh before retrying.'; return }
  finally { busy.value = false }
  await refresh(0)
}
onMounted(() => {
  void refresh()
  timer = setInterval(() => { if (!document.hidden) void refresh() }, 120000)
})
onUnmounted(() => clearInterval(timer))
</script>

<template>
  <section v-if="isAdmin" class="space-y-3 rounded-lg border p-4 text-sm">
    <h2 class="font-medium">Telegram chat access</h2>
    <p>New chats stay private until approved. This list refreshes every two minutes while visible. Existing token restrictions and exclusions still apply.</p>
    <p v-if="data?.nextExpiry" :class="{ 'font-semibold text-amber-600': Date.parse(data.nextExpiry) - Date.now() < 30 * 86400000 }">
      {{ data.configured }} configured chats · Next register expiry {{ new Date(data.nextExpiry).toLocaleString() }}
    </p>
    <p v-if="warning" role="alert">{{ warning }}</p>
    <form v-if="selected" class="grid gap-3" @submit.prevent="decide(selected.id)">
      <strong>{{ selected.title }} · {{ selected.id }} · {{ selected.members ?? 'Unknown number of' }} members</strong>
      <p>This applies to all tokens covering this chat, including their existing send and reply permissions. Revoke on withdrawal or any membership change.</p>
      <label>Private evidence reference (no messages or secrets) <input v-model="evidence" class="border p-2" maxlength="200" required></label>
      <label>Expires in your local time <input v-model="until" type="datetime-local" class="border p-2" required></label>
      <label><input v-model="confirmed" type="checkbox" required> Every participant explicitly consented to ongoing AI access to this chat’s full history and future messages.</label>
      <Button type="submit" :disabled="busy || !confirmed || !!warning">Approve this chat</Button>
      <Button type="button" variant="outline" :disabled="busy" @click="review()">Cancel</Button>
    </form>
    <template v-else>
      <form class="flex gap-2" @submit.prevent="refresh(0, search)">
        <input v-model="search" placeholder="Chat name or ID" aria-label="Find unapproved chat" class="min-w-0 flex-1 rounded border px-2" maxlength="120">
        <Button type="submit" variant="outline" :disabled="busy">Refresh</Button>
      </form>
      <details v-if="data">
        <summary class="cursor-pointer">{{ data.total }} matching chats outside register · {{ data.grants.length }} additional records · Checked {{ checked }}</summary>
        <div v-for="p in data.pending" :key="p.id" class="flex items-center justify-between gap-2 border-b py-2">
          <span>{{ p.title }} · {{ p.id }}</span>
          <Button :disabled="busy || !p.eligible || !!warning" variant="outline" @click="review(p)">{{ p.eligible ? 'Review' : 'Excluded' }}</Button>
        </div>
        <Button v-if="offset" :disabled="busy" variant="outline" @click="refresh(offset - 25)">Previous</Button>
        <Button v-if="offset + 25 < data.total" :disabled="busy" variant="outline" @click="refresh(offset + 25)">Next</Button>
        <div v-for="g in data.grants" :key="g.chat_id" class="flex items-center justify-between gap-2 py-2">
          <span>{{ g.title }} · {{ g.chat_id }} · {{ g.active ? 'Approved' : 'Held' }} · Expires {{ g.expiry }}</span>
          <Button variant="outline" :disabled="busy" @click="decide(g.chat_id, true)">Revoke</Button>
        </div>
      </details>
    </template>
  </section>
</template>
