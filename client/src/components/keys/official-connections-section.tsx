import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@/lib/api'
import { Button } from '@/components/ui/button'

interface Provider {
  id: 'gemini' | 'deepseek' | 'openai' | 'groq' | 'nvidia' | 'openrouter'
  name: string
  setupUrl: string
  docsUrl: string
  accountProbe: 'models' | 'balance' | 'key-info'
}
interface Account {
  keyId: number
  provider: Provider['id']
  enabled: boolean
  storedHealth: string
  activationRequired?: boolean
}
interface Inventory { providers: Provider[]; accounts: Account[] }
interface CatalogPreview {
  provider: Provider['id']
  checkedAt: string
  truncated: boolean
  models: { id: string; contextWindow?: number; maxOutputTokens?: number; advertisedTools: boolean; pricing: 'advertised_zero' | 'advertised_nonzero' | 'unknown' }[]
}
interface Probe {
  status: string
  checkedAt: string
  visibleModelCount?: number
  keyLimitUsd?: number | null
  keyRemainingUsd?: number | null
  freeModelDailyRequests?: { limit: number; used: number; remaining: number; observedFrom: string }
  freeQuotaRecorded?: boolean
  balances?: { currency: string; total: string; granted: string; toppedUp: string }[]
}

export function OfficialConnectionsSection({ onAddProvider }: { onAddProvider: (provider: 'google' | 'custom' | 'groq' | 'nvidia' | 'openrouter') => void }) {
  const [results, setResults] = useState<Record<number, Probe>>({})
  const queryClient = useQueryClient()
  const [stagingProvider, setStagingProvider] = useState<Provider['id'] | null>(null)
  const [stagedKey, setStagedKey] = useState('')
  const [staging, setStaging] = useState(false)
  const [stageMessage, setStageMessage] = useState('')
  async function stage(provider: Provider['id']) {
    if (staging || !stagedKey.trim()) return
    setStaging(true)
    setStageMessage('')
    try {
      const result = await apiFetch<{ enabled: boolean; created: boolean }>('/api/keys/official-connections/stage', { method: 'POST', body: JSON.stringify({ provider, key: stagedKey }) })
      setStageMessage(result.created ? 'Credential staged. Check metadata, then enable this individual key. Bulk enable will leave it disabled.' : result.enabled ? 'Credential already exists and is enabled. No changes made.' : 'Credential already exists disabled. No changes made.')
      setStagedKey('')
      setStagingProvider(null)
      await Promise.all(['keys', 'health', 'fallback', 'keys-providers'].map(key => queryClient.invalidateQueries({ queryKey: [key] })))
    } catch { setStageMessage('Credential could not be staged. No inference was requested.') }
    finally { setStaging(false) }
  }
  const [catalogs, setCatalogs] = useState<Record<number, CatalogPreview>>({})
  const catalog = useMutation<CatalogPreview, Error, number>({
    mutationFn: id => apiFetch('/api/keys/official-connections/' + id + '/catalog-preview', { method: 'POST' }),
    onSuccess: (result, id) => setCatalogs(previous => ({ ...previous, [id]: result })),
  })
  const query = useQuery<Inventory>({
    queryKey: ['keys', 'official-connections'],
    queryFn: () => apiFetch('/api/keys/official-connections'),
  })
  const probe = useMutation<Probe, Error, number>({
    mutationFn: id => apiFetch('/api/keys/official-connections/' + id + '/probe', { method: 'POST' }),
    onSuccess: (result, id) => setResults(previous => ({ ...previous, [id]: result })),
  })
  if (query.isPending || !query.data?.providers?.length) return null
  return (
    <section className="rounded-xl border p-4 space-y-3">
      <div>
        <h2 className="font-semibold">Official account connections · Experimental</h2>
        <p className="text-xs text-muted-foreground">API credentials, not consumer chat logins. Account checks do not prove free inference or authorize spending.</p>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        {query.data.providers.map(provider => (
          <div key={provider.id} className="rounded-lg border p-3 space-y-2 text-sm">
            <p className="font-medium">{provider.name}</p>
            <div className="flex flex-wrap gap-3 text-xs">
              <a className="underline" href={provider.setupUrl} target="_blank" rel="noreferrer">Open official API-key setup</a>
              <a className="underline" href={provider.docsUrl} target="_blank" rel="noreferrer">Documentation</a>
              <button type="button" className="underline" disabled={staging} onClick={() => { setStagedKey(''); setStageMessage(''); setStagingProvider(provider.id) }}>Stage API key</button>
              <button type="button" className="underline" onClick={() => onAddProvider(provider.id === 'gemini' ? 'google' : provider.id === 'deepseek' || provider.id === 'openai' ? 'custom' : provider.id)}>Existing add flow</button>
            </div>
            {stagingProvider === provider.id && <form className="space-y-2" onSubmit={e => { e.preventDefault(); void stage(provider.id) }}>
              <label className="block text-xs" htmlFor={'stage-key-' + provider.id}>API key (saved disabled)</label>
              <input id={'stage-key-' + provider.id} type="password" autoComplete="off" maxLength={8192} value={stagedKey} onChange={e => setStagedKey(e.target.value)} disabled={staging} className="w-full rounded border bg-background p-2 text-xs" required />
              <div className="flex gap-2"><Button type="submit" size="sm" disabled={staging || !stagedKey.trim()}>{staging ? 'Saving…' : 'Save disabled'}</Button><Button type="button" size="sm" variant="ghost" disabled={staging} onClick={() => { setStagedKey(''); setStagingProvider(null) }}>Cancel</Button></div>
            </form>}
            {provider.id === 'openai' && <p className="text-xs text-muted-foreground">Use the custom endpoint https://api.openai.com/v1 with an OpenAI API key. This is not ChatGPT plan authorization. Charges may apply.</p>}
            {provider.id === 'deepseek' && <p className="text-xs text-muted-foreground">Use Add key → Custom endpoint, with https://api.deepseek.com and your own API key. Charges may apply.</p>}
            {(query.data.accounts ?? []).filter(account => account.provider === provider.id).map(account => (
              <div className="border-t pt-2 space-y-1" key={account.keyId}>
                <div className="flex items-center justify-between gap-2">
                  <span>Credential #{account.keyId} · {account.activationRequired ? 'staged · individual activation required' : account.enabled ? account.storedHealth : 'disabled'}</span>
                  <Button type="button" size="sm" variant="outline" disabled={probe.isPending || catalog.isPending}
                    onClick={() => probe.mutate(account.keyId)}>
                    {probe.isPending && probe.variables === account.keyId ? 'Checking…' : 'Check account'}
                  </Button>
                </div>
                <Button type="button" size="sm" variant="outline" disabled={probe.isPending || catalog.isPending} onClick={() => catalog.mutate(account.keyId)}>{catalog.isPending && catalog.variables === account.keyId ? 'Reading catalog…' : provider.id === 'openrouter' ? 'Preview catalog and prices' : 'Preview visible models'}</Button>
                {catalogs[account.keyId] && <div className="rounded border p-2 text-xs space-y-1">
                  <p>{catalogs[account.keyId].models.length} catalog entries · {catalogs[account.keyId].models.filter(m => m.pricing === 'advertised_zero').length} advertised-zero · {catalogs[account.keyId].models.filter(m => m.pricing === 'unknown').length} unknown price</p>
                  <p className="text-muted-foreground">{new Date(catalogs[account.keyId].checkedAt).toLocaleString()} · Account quota, tool compatibility and actual inference remain unverified. No routes activated.{catalogs[account.keyId].truncated ? ' Catalog may be incomplete (bounded first page).' : ''}</p>
                  <div className="max-h-48 overflow-auto space-y-1">{catalogs[account.keyId].models.map(m => <p key={m.id} className="break-all">{m.id} · {m.pricing.replaceAll('_', ' ')}{m.contextWindow ? ' · ' + m.contextWindow + ' context' : ''}{m.maxOutputTokens ? ' · ' + m.maxOutputTokens + ' max output' : ''}{m.advertisedTools ? ' · tools advertised' : ''}</p>)}</div>
                </div>}
                {results[account.keyId] && <div className="text-xs text-muted-foreground">
                  <p>{results[account.keyId].status.replaceAll('_', ' ')} · {new Date(results[account.keyId].checkedAt).toLocaleTimeString()}</p>
                  {results[account.keyId].visibleModelCount !== undefined && <p>{results[account.keyId].visibleModelCount} catalog entries; inference unverified.</p>}
                  {results[account.keyId].keyRemainingUsd !== undefined && <p>Key budget remaining: {results[account.keyId].keyRemainingUsd === null ? 'Not specified' : 'USD ' + results[account.keyId].keyRemainingUsd}; not free allowance.</p>}
                  {results[account.keyId].freeModelDailyRequests && <div className="rounded border p-2">
                    <p>Provider-reported free requests: {results[account.keyId].freeModelDailyRequests!.remaining} / {results[account.keyId].freeModelDailyRequests!.limit} remaining ({results[account.keyId].freeModelDailyRequests!.used} used)</p>
                    <p>Observed {new Date(results[account.keyId].freeModelDailyRequests!.observedFrom).toLocaleString()} · Daily reset at 00:00 UTC · {results[account.keyId].freeQuotaRecorded ? 'Saved as admission evidence' : 'Not saved; display only'}. Does not establish inference permission.</p>
                  </div>}
                  {results[account.keyId].balances?.map((balance, index) =>
                    <p key={index}>{balance.currency} {balance.total} (granted {balance.granted}, topped up {balance.toppedUp})</p>)}
                </div>}
              </div>
            ))}
          </div>
        ))}
      </div>
      {stageMessage && <p role="status" className="text-xs text-muted-foreground">{stageMessage}</p>}
      {catalog.isError && <p className="text-xs text-destructive">Catalog preview failed; no routes were changed.</p>}
      {probe.isError && <p className="text-xs text-destructive">Account check failed. Confirm the credential and try again.</p>}
    </section>
  )
}
