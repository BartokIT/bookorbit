import { onUnmounted, ref } from 'vue'
import { toast } from 'vue-sonner'
import type { InducksSyncStatus } from '@bookorbit/types'
import { api } from '@/lib/api'

const POLL_INTERVAL_MS = 3_000

export function useInducksSync() {
  const status = ref<InducksSyncStatus | null>(null)
  const loading = ref(false)
  const triggering = ref(false)
  let pollTimer: ReturnType<typeof setInterval> | null = null

  function stopPolling() {
    if (!pollTimer) return
    clearInterval(pollTimer)
    pollTimer = null
  }

  function startPolling() {
    if (pollTimer) return
    pollTimer = setInterval(() => {
      void fetchStatus()
    }, POLL_INTERVAL_MS)
  }

  async function fetchStatus() {
    loading.value = true
    try {
      const res = await api('/api/v1/inducks/status')
      if (!res.ok) return
      const data: InducksSyncStatus = await res.json()
      status.value = data
      if (data.status === 'syncing') {
        startPolling()
      } else {
        stopPolling()
      }
    } catch {
      stopPolling()
    } finally {
      loading.value = false
    }
  }

  async function triggerSync(force = false) {
    triggering.value = true
    try {
      const res = await api('/api/v1/inducks/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => null)
        const message = typeof data?.message === 'string' ? data.message : 'Failed to start Inducks index sync'
        toast.error(message)
        return
      }
      const data: InducksSyncStatus = await res.json()
      status.value = data
      if (data.status === 'syncing') {
        startPolling()
      }
    } finally {
      triggering.value = false
    }
  }

  onUnmounted(stopPolling)

  return {
    status,
    loading,
    triggering,
    fetchStatus,
    triggerSync,
  }
}
