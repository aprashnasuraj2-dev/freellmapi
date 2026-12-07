import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'

type Adapter = { platform: string; name: string; keyless: boolean; totalModels: number; enabledModels: number; catalogModels: number; configuredKeys: number; usableKeys: number }
type Inventory = { adapters: Adapter[]; availableKeyless: {platform:string;name:string}[]; catalog: {appliedVersion?:string;appliedTier?:string;lastSyncMs?:number;lastError?:string}; notice:string }
type BrowserStatus = {available:boolean;busy:boolean;searchConfigured:boolean}
type Page = {url:string;content:string;truncated:boolean;elapsedMs:number;notice:string}
type Search = {results:{title:string;url:string;content:string}[]}

export function FreeResourcePanel() {
  const bridge = (window as Window & { __FREEAPI_SURAJ__?: { chooseBrowser?: () => Promise<boolean>; setSearchPort?: (port: number | null) => Promise<boolean> } }).__FREEAPI_SURAJ__
  const experimental = !!bridge
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [inventory, setInventory] = useState<Inventory>()
  const [browser, setBrowser] = useState<BrowserStatus>()
  const [filter, setFilter] = useState('')
  const [query, setQuery] = useState('')
  const [searchPort, setSearchPort] = useState('8080')
  const [url, setUrl] = useState('')
  const [page, setPage] = useState<Page>()
  const [search, setSearch] = useState<Search>()
  const [error, setError] = useState('')
  const [syncSummary, setSyncSummary] = useState('')
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController | undefined>(undefined)
  async function refresh(signal: AbortSignal) {
    const [data, status] = await Promise.all([apiFetch<Inventory>('/api/free-tier/resources', {signal}), apiFetch<BrowserStatus>('/api/search/local-browser', {signal})])
    if (!signal.aborted) { setInventory(data); setBrowser(status) }
  }
  async function run(fn: (signal:AbortSignal)=>Promise<void>) {
    if (active.current) return
    const ctrl = new AbortController()
    active.current = ctrl
    setBusy(true); setError('')
    try { await fn(ctrl.signal) }
    catch (e) { if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : 'Action failed') }
    finally { if (active.current === ctrl) { active.current = undefined; setBusy(false) } }
  }
  useEffect(() => {
    if (experimental && open) void run(refresh)
    else setBusy(false)
    return () => { active.current?.abort(); active.current = undefined }
  }, [experimental, open])
  if (!experimental) return null
  const providers = inventory?.adapters ?? []
  const visible = providers.filter(p => (p.name + ' ' + p.platform).toLowerCase().includes(filter.toLowerCase()))
  const total = providers.reduce((s,p)=>s+p.totalModels,0)
  return <details className="border-b px-4 py-2 text-sm" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer font-medium">Free Resource Manager · Independent web browser</summary>
    {open && <div className="mt-2 space-y-3 max-h-[65vh] overflow-auto">
      <p className="text-xs text-muted-foreground">Normal configured-provider routing; no mandatory account verification. Use legitimate free endpoints and keys. Catalog metadata does not guarantee billing or live availability.</p>
      <div className="grid grid-cols-2 gap-2 text-xs">
        <div className="rounded border p-2"><strong>{providers.length}</strong> adapters</div>
        <div className="rounded border p-2"><strong>{total}</strong> registered chat model rows</div>
        <div className="rounded border p-2"><strong>{providers.filter(p=>p.keyless).length}</strong> keyless adapters</div>
        <div className="rounded border p-2"><strong>{providers.filter(p=>p.usableKeys>0 && p.enabledModels>0).length}</strong> configured chat platforms</div>
      </div>
      <p className="text-xs">Catalog: {inventory?.catalog.appliedVersion ?? 'not loaded'} · {inventory?.catalog.appliedTier ?? 'unknown tier'}</p>
      {inventory?.catalog.lastSyncMs ? <p className="text-xs">Last successful sync: {new Date(inventory.catalog.lastSyncMs).toLocaleString()}</p> : null}
      {inventory?.catalog.lastError && <p className="text-xs text-destructive">Last sync error: {inventory.catalog.lastError}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={()=>void run(refresh)}>Refresh inventory</Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={()=>void run(async signal=>{ const result = await apiFetch<{ok:boolean;detail?:string}>('/api/free-tier/resources/sync',{method:'POST',signal}); await refresh(signal); if (!result.ok) throw Error(result.detail ?? 'Catalog sync failed'); void queryClient.invalidateQueries(); setSyncSummary('Catalog refresh complete.') })}>Sync catalog</Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={()=>void run(async signal=>{const result=await apiFetch<{endpoints:number;added:number;paidSkipped:number;failedEndpoints:number}>('/api/free-tier/resources/custom-sync',{method:'POST',signal}); await refresh(signal); void queryClient.invalidateQueries(); setSyncSummary(result.endpoints+' custom endpoints · '+result.added+' added · '+result.paidSkipped+' price/filter exclusions · '+result.failedEndpoints+' failed')})}>Sync custom models</Button>
        <Button size="sm" variant="outline" disabled={busy || !inventory?.availableKeyless.length} onClick={()=>void run(async signal=>{await apiFetch('/api/free-tier/resources/enable-keyless',{method:'POST',signal}); await refresh(signal); void queryClient.invalidateQueries()})}>Enable {inventory?.availableKeyless.length ?? 0} available keyless providers</Button>
      </div>
      {syncSummary && <p role="status" className="text-xs">{syncSummary}</p>}
      <input className="w-full rounded border bg-background p-2 text-xs" placeholder="Filter providers" value={filter} onChange={e=>setFilter(e.target.value)}/>
      <div className="max-h-52 overflow-auto text-xs">
        <table className="w-full"><thead><tr><th className="text-left">Provider</th><th>Keyless</th><th>Models</th><th>Keys</th></tr></thead><tbody>{visible.map(p=><tr className="border-t" key={p.platform}><td>{p.name}</td><td className="text-center">{p.keyless?'Yes':'—'}</td><td className="text-center">{p.enabledModels}/{p.totalModels}</td><td className="text-center">{p.usableKeys}/{p.configuredKeys}</td></tr>)}</tbody></table>
      </div>
      <div className="border-t pt-2 space-y-2">
        <strong>Local browser and search</strong>
        {bridge?.chooseBrowser && <Button size="sm" variant="outline" disabled={busy} onClick={()=>void run(async signal=>{ if (await bridge.chooseBrowser?.()) await refresh(signal) })}>Choose installed Obscura</Button>}
        {bridge?.setSearchPort && <div className="flex flex-wrap gap-2 items-end"><label className="text-xs">SearXNG port<input type="number" min={1024} max={65535} className="block w-24 rounded border bg-background p-1" value={searchPort} onChange={e=>setSearchPort(e.target.value)}/></label><Button size="sm" variant="outline" disabled={busy || !Number.isInteger(Number(searchPort)) || Number(searchPort)<1024 || Number(searchPort)>65535} onClick={()=>void run(async signal=>{if(await bridge.setSearchPort?.(Number(searchPort))) await refresh(signal)})}>Connect local search</Button><Button size="sm" variant="ghost" disabled={busy || !browser?.searchConfigured} onClick={()=>void run(async signal=>{if(await bridge.setSearchPort?.(null)) await refresh(signal)})}>Disconnect search</Button></div>}
        <p className="text-xs">Obscura: {browser?.available?'installed':'not configured'} · SearXNG: {browser?.searchConfigured?'configured':'optional, not configured'}. No remote browser API used by these actions.</p>
        {!browser?.available && <p className="text-xs">Extract the official standard Windows archive into %APPDATA%\freellm-suraj\obscura, keeping its DLLs beside obscura.exe. Restart or refresh.</p>}
        <div className="flex gap-2"><input className="min-w-0 flex-1 rounded border bg-background p-2 text-xs" placeholder="Search query" maxLength={400} value={query} onChange={e=>setQuery(e.target.value)}/><Button size="sm" disabled={busy||!browser?.searchConfigured||!query.trim()} onClick={()=>void run(async signal=>{setSearch(await apiFetch<Search>('/api/search/local-browser/search',{method:'POST',signal,body:JSON.stringify({query})}))})}>Local search</Button></div>
        {search?.results.map(hit=><div className="rounded border p-2 text-xs" key={hit.url}><strong>{hit.title}</strong><p className="break-all">{hit.url}</p><p>{hit.content}</p><Button size="sm" variant="outline" onClick={()=>setUrl(hit.url)}>Use URL</Button></div>)}
        <div className="flex gap-2"><input className="min-w-0 flex-1 rounded border bg-background p-2 text-xs" placeholder="https://example.com" maxLength={2048} value={url} onChange={e=>setUrl(e.target.value)}/><Button size="sm" disabled={busy||!browser?.available||!url.trim()} onClick={()=>void run(async signal=>{setPage(await apiFetch<Page>('/api/search/local-browser/read',{method:'POST',signal,body:JSON.stringify({url})}))})}>Read page</Button></div>
        {page && <div className="space-y-1 text-xs"><p>{page.url} · {page.elapsedMs} ms{page.truncated?' · truncated':''}</p><p>{page.notice}</p><pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded border p-2">{page.content}</pre><Button size="sm" variant="outline" onClick={()=>void navigator.clipboard.writeText(page.content).catch(()=>setError('Clipboard unavailable.'))}>Copy extracted text</Button></div>}
        {busy && <Button size="sm" variant="outline" onClick={()=>active.current?.abort()}>Cancel</Button>}
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      </div>
    </div>}
  </details>
}
