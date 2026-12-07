// One explicit slot for each native Ollama endpoint, held for the entire
// managed inference attempt or warm-up. No hidden application-level queue.
type SlotKind = 'inference' | 'warm';
interface Slot { readonly tag: string; readonly kind: SlotKind }
const active = new Map<number, Slot>();

export function localOllamaSlot(port: number): Slot | undefined {
  return active.get(port);
}

export function tryAcquireLocalOllamaSlot(port: number, tag: string, kind: SlotKind): (() => void) | undefined {
  if (active.has(port)) return undefined;
  const slot = Object.freeze({ tag, kind });
  active.set(port, slot);
  return () => {
    // An old or duplicate cleanup cannot release a newer owner's slot.
    if (active.get(port) === slot) active.delete(port);
  };
}
