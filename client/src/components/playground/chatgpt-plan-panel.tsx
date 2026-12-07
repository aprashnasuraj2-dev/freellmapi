import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'

type Session = { available: boolean; status: string; sharing: boolean; account: string }
type Model = { slug: string; displayName: string }
interface Bridge {
  status(): Promise<Session>
  setup?(): Promise<void>
  connect(): Promise<Session>
  models(): Promise<Model[]>
  run(model: string, input: string): Promise<{ text: string }>
  cancel(): Promise<void>
  disconnect(): Promise<void>
}

export function ChatGPTPlanPanel() {
  const bridge = (window as Window & { __FREEAPI_CHATGPT_PLAN__?: Bridge }).__FREEAPI_CHATGPT_PLAN__
  const [session, setSession] = useState<Session>()
  const [models, setModels] = useState<Model[]>([])
  const [model, setModel] = useState('')
  const [input, setInput] = useState('')
  const [output, setOutput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(false)
  const inProgress = useRef(false)
  useEffect(() => {
    mounted.current = true
    if (bridge) void bridge.status().then(s => { if (mounted.current) setSession(s) })
      .catch(() => { if (mounted.current) setError('Could not read the local ChatGPT connection.') })
    return () => {
      mounted.current = false
      if (inProgress.current) void bridge?.cancel().catch(() => {})
    }
  }, [bridge])
  if (!bridge) return null
  const authorized = session?.available && session.status === 'connected' && session.sharing
  async function perform(action: () => Promise<void>) {
    if (inProgress.current) return
    inProgress.current = true
    setBusy(true)
    setError('')
    try { await action() }
    catch { if (mounted.current) setError('ChatGPT plan action failed or was canceled. Check your account and usage, then try again.') }
    finally {
      inProgress.current = false
      if (mounted.current) setBusy(false)
    }
  }
  function clearModelSelection() { setModels([]); setModel(''); setOutput(''); setInput('') }
  return (
    <details className="border-b px-4 py-2 text-sm">
      <summary className="cursor-pointer font-medium">ChatGPT plan · Local experimental Playground</summary>
      <div className="mt-3 space-y-3 max-h-[60vh] overflow-auto">
        <p className="text-xs text-muted-foreground">Separate from OpenAI API keys and gateway routing. Prompts are sent to OpenAI only after native confirmation. No external client access, automatic retries, or paid fallback. This panel does not save prompts to the gateway conversation database.</p>
        {!session?.available && <p className="text-xs">Install the optional official DevKit and use protected OS storage. On freellm-suraj for Windows, reveal the setup script, review it and run it yourself in PowerShell. Restart the app after setup.</p>}
        <p role="status">{session?.status ?? 'Checking connection…'}{session?.account ? ' · ' + session.account : ''}{authorized ? ' · ChatGPT plan usage enabled' : ''}</p>
        <div className="flex flex-wrap gap-2 items-center">
          {!session?.available && bridge.setup && <Button size="sm" variant="outline" disabled={busy} onClick={() => void perform(async () => { await bridge.setup?.() })}>Show Windows setup script</Button>}
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void perform(async () => { setSession(await bridge.status()) })}>Refresh connection</Button>
          <Button size="sm" variant="outline" disabled={busy || !session?.available} onClick={() => void perform(async () => {
            clearModelSelection()
            setSession(await bridge.connect())
          })}>{authorized ? 'Reconnect ChatGPT' : 'Continue with ChatGPT'}</Button>
          <Button size="sm" variant="outline" disabled={busy || !authorized} onClick={() => void perform(async () => {
            const available = await bridge.models()
            setModels(available)
            setModel(available[0]?.slug ?? '')
          })}>Load available models</Button>
          <Button size="sm" variant="outline" disabled={busy || session?.status !== 'connected'} onClick={() => void perform(async () => {
            await bridge.disconnect()
            clearModelSelection()
            setSession(await bridge.status())
          })}>Disconnect</Button>
          <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer" className="underline text-xs">Manage usage</a>
          {busy && <Button size="sm" variant="outline" onClick={() => void bridge.cancel().catch(() => {})}>Cancel</Button>}
        </div>
        {authorized && <div className="space-y-2">
          <label className="block text-xs">Model
            <select className="block w-full rounded border bg-background p-2" value={model} disabled={busy} onChange={e => setModel(e.target.value)}>
              <option value="">Choose an available model</option>
              {models.map(m => <option key={m.slug} value={m.slug}>{m.displayName} ({m.slug})</option>)}
            </select>
          </label>
          <label className="block text-xs">Prompt (sent to OpenAI)
            <textarea className="block w-full min-h-20 rounded border bg-background p-2" maxLength={32000} value={input} disabled={busy} onChange={e => setInput(e.target.value)} />
          </label>
          <Button size="sm" disabled={busy || !model || !input.trim()} onClick={() => void perform(async () => {
            setOutput('')
            const result = await bridge.run(model, input)
            if (mounted.current) setOutput(result.text)
          })}>Run using ChatGPT plan</Button>
          {output && <pre className="whitespace-pre-wrap break-words rounded border p-2 text-sm">{output}</pre>}
        </div>}
        {error && <p role="alert" className="text-destructive text-xs">{error}</p>}
      </div>
    </details>
  )
}
