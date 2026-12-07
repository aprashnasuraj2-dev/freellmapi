import { useEffect, useRef, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Dialog, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { useI18n } from '@/i18n'
import { toast } from '@/lib/toast'
import { formatContext } from '@/lib/routing'

// #488: relays add and drop models weekly, so keeping a custom endpoint's model
// list current by hand means re-running `curl .../v1/models | jq` every so
// often. Ask the endpoint instead, tick the ones to keep, register them in one
// call. Reads only the user's OWN endpoint with the user's OWN key.
//
// #1348: the same dialog serves built-in provider keys whose platform the
// catalog carries no models for. The list comes from that provider's own
// /models, picks register as discovered rows, and only chat models can be
// picked (the catalog owns media and embedding rows for built-in platforms).

export interface DiscoveredModel {
  id: string
  ownedBy: string | null
  registered: boolean
  digest?: string
  registeredDigest?: string
  identityChanged?: boolean
  modelWindow?: number
  runtimeContextWindow?: number
  supportsTools?: boolean
  supportsVision?: boolean
  state?: 'cold' | 'resident' | 'loading' | 'busy' | 'excluded' | 'unverified'
  selectable?: boolean
  reason?: string
  /** Approximate context window in tokens when the upstream advertises one. */
  contextWindow?: number
  /** Human-readable price hint ("free", "$1.25/M in $2/M out") when present (#685). */
  priceNote?: string
  /** The server's verdict on whether the note means free — the only thing this
   *  picker badges green, so "$10/M in" can never read as free. */
  isFree?: boolean
  /** True when the upstream advertises image input. */
  vision?: boolean
  /** Present only when the model is discernibly NOT a chat model (#1051). The
   *  server routes it to the matching table on register; video is skipped. */
  kind?: 'embedding' | 'image' | 'audio' | 'transcription' | 'video'
}

interface DiscoverResponse {
  baseUrl: string
  keyId: number | null
  models: DiscoveredModel[]
  total: number
  registeredCount: number
  truncated?: boolean
}

/** How the endpoint is named to the server: a saved key row, or a base URL the
 *  user is still typing (with the key they typed alongside it). */
export interface EndpointRef {
  keyId?: number
  baseUrl?: string
  apiKey?: string
  /** Group to file a NEW endpoint under on register (#1176); blank leaves it. */
  groupLabel?: string
}

export function DiscoverModelsDialog({
  open,
  onOpenChange,
  endpoint,
  onRegistered,
  builtin = false,
  nativeOllama = false,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  endpoint: EndpointRef
  onRegistered?: () => void
  /** A built-in provider key rather than a custom endpoint (#1348). */
  builtin?: boolean
  nativeOllama?: boolean
}) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  // Only the ids the user ticked. Already-registered ones are rendered checked
  // and disabled without living here, so the list reads as "what this endpoint
  // will serve" while the Add button still counts only what is genuinely new.
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [warmId, setWarmId] = useState('')
  const [keepAlive, setKeepAlive] = useState('300')
  const [numCtx, setNumCtx] = useState('')
  const warmAbort = useRef<AbortController | null>(null)
  useEffect(() => () => warmAbort.current?.abort(), [])

  // A query, not a mutation: the dialog is mounted only while open, so the
  // fetch fires on mount and the component needs no reset effect.
  const discover = useQuery<DiscoverResponse>({
    queryKey: ['custom-endpoint-models', builtin, nativeOllama, endpoint.keyId ?? null, endpoint.baseUrl ?? null],
    queryFn: ({ signal }) => apiFetch(nativeOllama ? '/api/keys/local-ollama/discover' : '/api/keys/custom/discover-models', {
      method: 'POST', signal,
      body: JSON.stringify(nativeOllama ? {} : { keyId: endpoint.keyId, baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey }),
    }),
    retry: false,
    gcTime: 0,
    staleTime: 0,
  })
  const models = discover.data?.models ?? []
  const warmModel = models.find(m => m.id === warmId && m.selectable && m.digest)
  const keep = Number(keepAlive)
  const ctx = numCtx.trim() === '' ? undefined : Number(numCtx)
  const canWarm = !!warmModel && Number.isInteger(keep) && keep >= 1 && keep <= 3600
    && (ctx === undefined || (Number.isInteger(ctx) && ctx >= 512 && ctx <= 131072 && warmModel.modelWindow !== undefined && ctx <= warmModel.modelWindow))
  const warm = useMutation<DiscoveredModel & { generatedTokens: number; generationTokensPerSecond?: number; promptTokensPerSecond?: number; loadDurationNs?: number }>({
    meta: { silenceToast: true },
    mutationFn: () => {
      if (!canWarm || !warmModel) throw new Error('Select a model and valid warm-up settings.')
      warmAbort.current = new AbortController()
      return apiFetch('/api/keys/local-ollama/warm', { method: 'POST', signal: warmAbort.current.signal,
        body: JSON.stringify({ id: warmModel.id, digest: warmModel.digest, keepAliveSeconds: keep, numCtx: ctx }) })
    },
    onSuccess: () => { void discover.refetch() },
    onSettled: () => { warmAbort.current = null },
  })

  const register = useMutation<{ created: number }>({
    meta: { silenceToast: true },
    mutationFn: () => nativeOllama
      ? apiFetch('/api/keys/local-ollama/register', {
        method: 'POST',
        body: JSON.stringify({ models: models.filter(m => selected.has(m.id) && !m.registered && m.selectable && m.digest).map(m => ({ id: m.id, digest: m.digest })) }),
      })
      : builtin
      ? apiFetch('/api/keys/discovered-models', {
        method: 'POST',
        body: JSON.stringify({ keyId: endpoint.keyId, models: [...selected] }),
      })
      : apiFetch('/api/keys/custom', {
        method: 'POST',
        body: JSON.stringify({
          ...(endpoint.keyId === undefined ? { baseUrl: endpoint.baseUrl } : { keyId: endpoint.keyId }),
          ...(endpoint.apiKey ? { apiKey: endpoint.apiKey } : {}),
          ...(endpoint.groupLabel?.trim() ? { groupLabel: endpoint.groupLabel.trim() } : {}),
          // #1506: forward each picked model's discovered kind so the server
          // registers generic-id media/embedding models in the right table
          // instead of re-classifying by id and dropping them to chat.
          models: [...selected].map(id => {
            const discovered = models.find(m => m.id === id)
            if (discovered?.kind) return { model: id, kind: discovered.kind }
            const contextWindow = discovered?.contextWindow
            return typeof contextWindow === 'number' && Number.isSafeInteger(contextWindow) && contextWindow > 0
              ? { model: id, contextWindow }
              : id
          }),
        }),
      }),
    onSuccess: (data) => {
      for (const key of ['keys', 'health', 'fallback', 'models']) {
        queryClient.invalidateQueries({ queryKey: [key] })
      }
      toast.success(t('keys.modelsAdded', { count: data.created }))
      onOpenChange(false)
      onRegistered?.()
    },
  })

  const toggle = (id: string) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // Built-in picks are chat-only, so a media or embedding row stays locked.
  const locked = (m: DiscoveredModel) => m.registered || (nativeOllama && !m.selectable) || (builtin && m.kind !== undefined)
  const selectable = models.filter(m => !locked(m))
  const allSelected = selectable.length > 0 && selectable.every(m => selected.has(m.id))
  const toggleAll = () => {
    setSelected(prev => {
      const next = new Set(prev)
      for (const model of selectable) {
        if (allSelected) next.delete(model.id)
        else next.add(model.id)
      }
      return next
    })
  }

  const newCount = nativeOllama ? selectable.filter(m => selected.has(m.id)).length : selected.size

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup maxWidth="max-w-xl">
        <DialogTitle>{nativeOllama ? 'Ollama on this computer' : t('keys.discoverTitle')}</DialogTitle>
        <p className="mt-1 text-xs text-muted-foreground">{nativeOllama ? 'Inspect downloaded models on the gateway host. Managed inference rechecks the registered digest and active context; warm the model before use. This does not make other routes local-only.' : t('keys.discoverHint')}</p>
        {nativeOllama && discover.data?.truncated && <p className="mt-2 text-xs text-muted-foreground">Showing the first 32 installed tags.</p>}

        {discover.isPending && (
          <p className="mt-4 text-xs text-muted-foreground">{t('common.loading')}</p>
        )}

        {discover.isError && (
          <p className="mt-4 text-xs text-destructive">{(discover.error as Error).message}</p>
        )}

        {discover.isSuccess && models.length === 0 && (
          <p className="mt-4 text-xs text-muted-foreground">{t('keys.discoverEmpty')}</p>
        )}

        {models.length > 0 && (
          <>
            <label className="mt-4 flex items-center gap-2 text-xs font-medium">
              <input
                type="checkbox"
                checked={allSelected}
                disabled={selectable.length === 0}
                onChange={toggleAll}
                className="size-4 accent-primary"
              />
              <span>{t('keys.discoverSelectAll')}</span>
            </label>
            <div className="mt-2 max-h-[45vh] overflow-y-auto rounded-2xl border divide-y">
              {models.map(model => (
                <label
                  key={model.id}
                  className={`flex items-center gap-2 px-3 py-2 text-xs ${locked(model) ? 'bg-muted/40' : 'cursor-pointer hover:bg-muted/30'}`}
                >
                  <input
                    type="checkbox"
                    checked={model.registered || selected.has(model.id)}
                    disabled={locked(model)}
                    onChange={() => toggle(model.id)}
                    className="size-4 accent-primary"
                  />
                  <code className="min-w-0 flex-1 truncate font-mono" title={model.id}>{model.id}</code>
                  {nativeOllama && <span className="text-[10px] text-muted-foreground" title={[model.reason, model.digest, model.modelWindow ? 'Model ceiling: ' + model.modelWindow : '', model.runtimeContextWindow ? 'Active context: ' + model.runtimeContextWindow : ''].filter(Boolean).join('\n')}>
                    {model.identityChanged ? 'Digest changed' : model.state}{model.runtimeContextWindow ? ' · ' + formatContext(model.runtimeContextWindow) : ''}
                  </span>}
                  {/* Same chips as the models table, so a discovered row reads
                      the way a registered one will. */}
                  {(model.vision || model.supportsVision) && (
                    <span title={t('models.visionTitle')} className="shrink-0 rounded-full bg-cyan-600/15 px-1.5 py-0.5 text-[10px] text-cyan-700 dark:bg-cyan-400/15 dark:text-cyan-400">
                      {t('models.vision')}
                    </span>
                  )}
                  {/* #1051: a non-chat model registers into its own table (or,
                      for video, is skipped), so say what the row IS up front. */}
                  {model.kind && (
                    <span className="shrink-0 rounded-full bg-violet-600/15 px-1.5 py-0.5 text-[10px] text-violet-700 dark:bg-violet-400/15 dark:text-violet-400">
                      {model.kind}
                    </span>
                  )}
                  {model.contextWindow !== undefined && model.contextWindow > 0 && (
                    <span title={t('models.ctxTitle')} className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground tabular-nums">
                      {t('models.ctxBadge', { size: formatContext(model.contextWindow) })}
                    </span>
                  )}
                  {model.priceNote && (
                    <span
                      className={`shrink-0 max-w-[140px] truncate rounded-full px-1.5 py-0.5 text-[10px] ${
                        model.isFree
                          ? 'bg-emerald-600/15 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-400'
                          : 'bg-muted text-muted-foreground'
                      }`}
                      title={model.priceNote}
                    >
                      {model.priceNote}
                    </span>
                  )}
                  {model.ownedBy && (
                    <span className="shrink-0 text-[11px] text-muted-foreground">{model.ownedBy}</span>
                  )}
                  {model.registered && (
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {t('keys.discoverAlreadyAdded')}
                    </span>
                  )}
                </label>
              ))}
            </div>
          </>
        )}

        {nativeOllama && models.some(m => m.selectable) && (
          <div className="mt-4 space-y-2 border rounded-xl p-3 text-xs">
            <p className="font-medium">Warm up a downloaded model</p>
            <select aria-label="Ollama model to warm" className="w-full rounded border bg-background p-2" value={warmId} disabled={warm.isPending} onChange={e => { setWarmId(e.target.value); warm.reset() }}>
              <option value="">Select a tag</option>
              {models.filter(m => m.selectable && m.digest).map(m => <option key={m.id} value={m.id}>{m.id}</option>)}
            </select>
            <div className="flex flex-wrap gap-2">
              <label>Keep alive (seconds)<input className="block w-28 rounded border bg-background p-1" type="number" min={1} max={3600} value={keepAlive} disabled={warm.isPending} onChange={e => setKeepAlive(e.target.value)} /></label>
              <label>Context (optional)<input className="block w-32 rounded border bg-background p-1" type="number" min={512} max={131072} placeholder="Daemon default" value={numCtx} disabled={warm.isPending} onChange={e => setNumCtx(e.target.value)} /></label>
            </div>
            <p className="text-muted-foreground">Higher context allocations may exceed available RAM or VRAM.</p>
            <Button size="sm" variant="outline" disabled={!canWarm || warm.isPending} onClick={() => warm.mutate()}>{warm.isPending ? 'Loading / probing…' : 'Warm up'}</Button>
            {warm.isPending && <Button size="sm" variant="ghost" onClick={() => warmAbort.current?.abort()}>Cancel probe</Button>}
            {warm.isError && <p className="text-destructive">{(warm.error as Error).message}</p>}
            {warm.data && <p>Probe generated {warm.data.generatedTokens} tokens; active context: {warm.data.runtimeContextWindow ?? 'unknown'}. {warm.data.generationTokensPerSecond !== undefined && <>Generation: {warm.data.generationTokensPerSecond.toFixed(1)} tokens/s. </>}{warm.data.promptTokensPerSecond !== undefined && <>Prefill: {warm.data.promptTokensPerSecond.toFixed(1)} tokens/s. </>}{warm.data.loadDurationNs !== undefined && <>Load: {(warm.data.loadDurationNs / 1e9).toFixed(2)} s.</>}</p>}
          </div>
        )}
        {register.isError && (
          <p className="mt-3 text-xs text-destructive">{(register.error as Error).message}</p>
        )}

        <div className="mt-5 flex items-center justify-end gap-2">
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            size="sm"
            onClick={() => register.mutate()}
            disabled={newCount === 0 || register.isPending || warm.isPending}
          >
            {newCount === 1 ? t('keys.addModel') : t('keys.addModels', { count: newCount })}
          </Button>
        </div>
      </DialogPopup>
    </Dialog>
  )
}
