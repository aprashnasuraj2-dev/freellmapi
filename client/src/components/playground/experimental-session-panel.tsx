import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'

type Session = { name: string; version: string; port: number; awakeUntil: number; launcherAvailable: boolean }
interface Bridge {
  status(): Promise<Session>
  launcher(): Promise<void>
  awakeStart(): Promise<Session>
  awakeStop(): Promise<Session>
}

export function ExperimentalSessionPanel() {
  const bridge = (window as Window & { __FREEAPI_SURAJ__?: Bridge }).__FREEAPI_SURAJ__
  const [session, setSession] = useState<Session>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!bridge) return
    let mounted = true
    const refresh = () => { void bridge.status().then(value => { if (mounted) setSession(value) }).catch(() => {}) }
    refresh()
    const timer = window.setInterval(refresh, 15000)
    return () => { mounted = false; window.clearInterval(timer) }
  }, [bridge])
  if (!bridge) return null
  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true); setError('')
    try { await action() }
    catch { setError('Desktop action unavailable. Check the running experimental build.') }
    finally { setBusy(false) }
  }
  return <details className="border-b px-4 py-2 text-sm">
    <summary className="cursor-pointer font-medium">freellm-suraj · Long session</summary>
    <div className="mt-2 space-y-2">
      <p>{session ? session.name + ' ' + session.version : 'Reading desktop identity…'}</p>
      <p className="text-xs text-muted-foreground">Claude gateway: http://127.0.0.1:{session?.port ?? 31416} · OpenAI gateway: /v1</p>
      <p className="text-xs text-muted-foreground">Keep-awake is optional and does not send inference or promise four-hour completion. The Windows launcher uses your own gateway key, not subscription tokens.</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy || !session?.launcherAvailable} onClick={() => void run(async () => { await bridge.launcher() })}>Show Claude Code launcher</Button>
        <Button size="sm" variant="outline" disabled={busy || !session || !!session.awakeUntil} onClick={() => void run(async () => { setSession(await bridge.awakeStart()) })}>Keep awake up to 4h</Button>
        <Button size="sm" variant="outline" disabled={busy || !session?.awakeUntil} onClick={() => void run(async () => { setSession(await bridge.awakeStop()) })}>Stop keep-awake</Button>
      </div>
      <p role="status" className="text-xs">{session?.awakeUntil ? 'Wake protection requested until ' + new Date(session.awakeUntil).toLocaleTimeString() : 'Normal power management'}</p>
      {error && <p role="alert" className="text-destructive text-xs">{error}</p>}
    </div>
  </details>
}
