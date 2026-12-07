import { useEffect, useRef, useState } from 'react'
import { API_BASE, apiFetch } from '@/lib/api'
import { Button } from '@/components/ui/button'

type Protocol = 'chat' | 'messages' | 'responses'
type Policy = 'configured' | 'local-only' | 'free-only'
type Preview = { model: string; mode: Policy; rows: { modelId: string; platform: string; priority: number; result: string; reasons: string[] }[]; truncated: boolean; guarantees: string }
type Result = { label: string; requested: string; routed: string | null; status: number; ms: number; matched: boolean | null; text: string; raw: string }
export function labRequest(protocol: Protocol, model: string, prompt: string, maxTokens: number, temperature: number) {
  const messages = [{ role: 'user', content: prompt }]
  if (protocol === 'responses') return { path: '/v1/responses', body: { model, input: prompt, max_output_tokens: maxTokens, temperature } }
  if (protocol === 'messages') return { path: '/v1/messages', body: { model, messages, max_tokens: maxTokens, temperature } }
  return { path: '/v1/chat/completions', body: { model, messages, max_tokens: maxTokens, temperature, stream: false } }
}
export function labAnswer(protocol: Protocol, raw: string): string {
  try {
    const json = JSON.parse(raw)
    const text = protocol === 'chat' ? json.choices?.[0]?.message?.content
      : protocol === 'messages' ? json.content?.filter((part: { type: string }) => part.type === 'text').map((part: { text: string }) => part.text).join('')
      : json.output_text ?? json.output?.flatMap((item: { content?: unknown[] }) => item.content ?? []).filter((part: { type: string }) => part.type === 'output_text').map((part: { text: string }) => part.text).join('')
    return typeof text === 'string' ? text : ''
  } catch { return '' }
}
async function boundedText(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let text = '', bytes = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) return text + decoder.decode()
      bytes += part.value.byteLength
      if (bytes > 256 * 1024) throw Error('Response exceeds the lab display limit.')
      text += decoder.decode(part.value, { stream: true })
    }
  } finally { await reader.cancel().catch(() => {}) }
}

export function ExperimentLab({ apiKey }: { apiKey?: string }) {
  const [protocol, setProtocol] = useState<Protocol>('chat')
  const [policy, setPolicy] = useState<Policy>('configured')
  const [modelA, setModelA] = useState('auto')
  const [modelB, setModelB] = useState('')
  const [prompt, setPrompt] = useState('')
  const [variant, setVariant] = useState('')
  const [expected, setExpected] = useState('')
  const [maxTokens, setMaxTokens] = useState(256)
  const [temperature, setTemperature] = useState(0)
  const [results, setResults] = useState<Result[]>([])
  const [previews, setPreviews] = useState<Preview[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => active.current?.abort(), [])
  const valid = !!modelA.trim() && modelA.length <= 300 && modelB.length <= 300 && Number.isInteger(maxTokens) && maxTokens >= 1 && maxTokens <= 4096 && Number.isFinite(temperature) && temperature >= 0 && temperature <= 1
  const cases = [{ label: 'A', model: modelA.trim(), prompt }, ...(modelB.trim() || variant.trim() ? [{ label: 'B', model: modelB.trim() || modelA.trim(), prompt: variant.trim() || prompt }] : [])]
  async function execute(inference: boolean) {
    if (active.current || !valid || (inference && (!apiKey || !prompt.trim()))) return
    const ctrl = new AbortController()
    active.current = ctrl
    setBusy(true); setError(''); setPreviews([]); setResults([])
    try {
      const verified: Preview[] = []
      // All cases preflight before any inference. A preview is advisory and
      // the actual request still uses server-enforced restrictive policy.
      for (const test of cases) {
        const preview = await apiFetch<Preview>('/api/fallback/preflight', { method: 'POST', signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(15000)]),
          body: JSON.stringify({ model: test.model, mode: policy, minContext: Math.ceil(test.prompt.length / 3) + maxTokens, tools: false }) })
        verified.push(preview)
      }
      setPreviews(verified)
      if (!inference) return
      if (policy !== 'configured' && verified.some(p => !p.rows.some(r => r.result === 'candidate'))) throw Error('No eligible candidate for one or more cases. No inference sent.')
      for (const test of cases) {
        ctrl.signal.throwIfAborted()
        const request = labRequest(protocol, test.model, test.prompt, maxTokens, temperature)
        const start = performance.now()
        const response = await fetch(API_BASE + request.path, { method: 'POST', redirect: 'error',
          signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(180000)]), headers: {
            Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json',
            ...(policy === 'configured' ? {} : { 'X-FreeLLM-Routing-Policy': policy }), 'X-FreeLLM-Cache': 'off',
          }, body: JSON.stringify(request.body) })
        if (policy !== 'configured' && response.headers.get('X-FreeLLM-Routing-Policy') !== policy) {
          await response.body?.cancel().catch(() => {})
          throw Error('Gateway did not confirm the restrictive policy. No further requests sent.')
        }
        const raw = await boundedText(response)
        const text = labAnswer(protocol, raw)
        const result = { label: test.label, requested: test.model, routed: response.headers.get('X-Routed-Via'),
          status: response.status, ms: Math.round(performance.now() - start),
          matched: expected.trim() ? response.ok && text.includes(expected) : null, text, raw }
        setResults(previous => [...previous, result])
        if (!response.ok) throw Error('The gateway returned HTTP ' + response.status + '. Stopping the experiment.')
      }
    } catch (e) {
      setError(ctrl.signal.aborted ? 'Canceled.' : e instanceof Error ? e.message : 'Experiment failed.')
    } finally { if (active.current === ctrl) { active.current = undefined; setBusy(false) } }
  }
  const inputClass = 'block w-full rounded border bg-background p-1.5 text-xs'
  return <details className="border-b px-4 py-2 text-sm">
    <summary className="cursor-pointer font-medium">Experiment Lab · Arena / Console / Prompt Lab / Evaluation / Routing</summary>
    <div className="mt-3 max-h-[60vh] overflow-auto space-y-3">
      <p className="text-xs text-muted-foreground">Run one or two sequential text cases. Routing preflight consumes no inference; configured-pool runs use the ordinary provider chain. Catalog labels do not guarantee zero billing; use free endpoints and keys. Scores are literal substring matches, not subjective quality. A fallback result is not evidence about the requested model.</p>
      <fieldset disabled={busy} className="space-y-2">
        <div className="grid grid-cols-2 gap-2">
          <label>Protocol<select className={inputClass} value={protocol} onChange={e => setProtocol(e.target.value as Protocol)}><option value="chat">OpenAI Chat</option><option value="messages">Anthropic Messages</option><option value="responses">OpenAI Responses</option></select></label>
          <label>Policy<select className={inputClass} value={policy} onChange={e => setPolicy(e.target.value as Policy)}><option value="configured">Configured provider pool</option><option value="local-only">Managed local only (optional)</option><option value="free-only">Strict free-only (optional)</option></select></label>
          <label>Model A<input className={inputClass} value={modelA} maxLength={300} onChange={e => setModelA(e.target.value)} /></label>
          <label>Model B (optional)<input className={inputClass} value={modelB} maxLength={300} onChange={e => setModelB(e.target.value)} /></label>
          <label>Max output tokens<input type="number" min={1} max={4096} className={inputClass} value={maxTokens} onChange={e => setMaxTokens(Number(e.target.value))} /></label>
          <label>Temperature<input type="number" min={0} max={1} step={0.1} className={inputClass} value={temperature} onChange={e => setTemperature(Number(e.target.value))} /></label>
        </div>
        <label className="block">Prompt A<textarea className={inputClass} maxLength={12000} value={prompt} onChange={e => setPrompt(e.target.value)} /></label>
        <label className="block">Prompt B (optional variant)<textarea className={inputClass} maxLength={12000} value={variant} onChange={e => setVariant(e.target.value)} /></label>
        <label className="block">Expected substring (optional, case-sensitive)<input className={inputClass} maxLength={1000} value={expected} onChange={e => setExpected(e.target.value)} /></label>
        <details><summary>API Console · request preview (no credentials)</summary><pre className="whitespace-pre-wrap break-words text-xs">{JSON.stringify(cases.map(c => labRequest(protocol, c.model, c.prompt, maxTokens, temperature)), null, 2)}</pre></details>
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={!valid || busy} onClick={() => void execute(false)}>Simulate routing</Button>
        <Button size="sm" disabled={!valid || busy || !apiKey || !prompt.trim()} onClick={() => void execute(true)}>Run {cases.length} {cases.length === 1 ? 'case' : 'cases'}</Button>
        {busy && <Button size="sm" variant="outline" onClick={() => active.current?.abort()}>Cancel</Button>}
      </div>
      {previews.map((p,i) => <div className="rounded border p-2 text-xs" key={i}><strong>Preflight {p.model}</strong><p>{p.guarantees}</p>{p.rows.slice(0,20).map((row,j) => <div key={j}>{row.platform}/{row.modelId}: {row.result}{row.reasons.length ? ' — ' + row.reasons.join(', ') : ''}</div>)}{p.rows.length > 20 || p.truncated ? <p>Additional candidates omitted.</p> : null}</div>)}
      {results.map(result => <div className="rounded border p-2 space-y-1 text-xs" key={result.label}>
        <strong>Case {result.label} · HTTP {result.status} · {result.ms} ms</strong>
        <p>Requested: {result.requested} · Routed via: {result.routed ?? 'not reported'} · Score: {result.matched == null ? 'not scored' : result.matched ? 'match' : 'no match'}</p>
        <pre className="whitespace-pre-wrap break-words">{result.text}</pre>
        <details><summary>Response JSON</summary><pre className="whitespace-pre-wrap break-words">{result.raw}</pre></details>
      </div>)}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  </details>
}
