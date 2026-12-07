// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatGPTPlanPanel } from './chatgpt-plan-panel'

const granted = { available: true, status: 'connected', sharing: true, account: 'fixture@example.invalid' }
let root: Root
let container: HTMLDivElement
function bridge(status = granted) {
  return {
    status: vi.fn(async () => status),
    connect: vi.fn(async () => granted),
    models: vi.fn(async () => [{ slug: 'fixture-model', displayName: 'Fixture' }]),
    run: vi.fn(async () => ({ text: 'Completed fixture response' })),
    cancel: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
  }
}
function click(label: string) {
  const target = [...container.querySelectorAll('button')].find(b => b.textContent === label)!
  expect(target).toBeDefined()
  return act(async () => target.click())
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})
async function render() { await act(async () => root.render(<ChatGPTPlanPanel />)) }

describe('local ChatGPT plan Playground', () => {
  it('exposes no plan controls in the ordinary browser', async () => {
    await render()
    expect(container.textContent).toBe('')
  })
  it('does not allow inference with identity-only permission', async () => {
    const api = bridge({ ...granted, sharing: false })
    vi.stubGlobal('__FREEAPI_CHATGPT_PLAN__', api)
    await render()
    expect(container.querySelector('textarea')).toBeNull()
    const button = [...container.querySelectorAll('button')].find(b => b.textContent === 'Load available models')
    expect(button?.disabled).toBe(true)
    expect(api.run).not.toHaveBeenCalled()
  })
  it('loads only explicitly requested models and runs only the chosen model through IPC', async () => {
    const api = bridge()
    vi.stubGlobal('__FREEAPI_CHATGPT_PLAN__', api)
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await render()
    expect(api.models).not.toHaveBeenCalled()
    expect(api.run).not.toHaveBeenCalled()
    await click('Load available models')
    const input = container.querySelector('textarea')!
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, 'Explicit fixture prompt')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('Run using ChatGPT plan')
    expect(api.run).toHaveBeenCalledExactlyOnceWith('fixture-model', 'Explicit fixture prompt')
    expect(container.textContent).toContain('Completed fixture response')
    expect(fetch).not.toHaveBeenCalled()
  })
  it('does not enable connection when protected runtime is unavailable', async () => {
    const api = bridge({ ...granted, available: false, status: 'disconnected', sharing: false })
    vi.stubGlobal('__FREEAPI_CHATGPT_PLAN__', api)
    await render()
    const button = [...container.querySelectorAll('button')].find(b => b.textContent === 'Continue with ChatGPT')
    expect(button?.disabled).toBe(true)
    expect(api.connect).not.toHaveBeenCalled()
  })
})
