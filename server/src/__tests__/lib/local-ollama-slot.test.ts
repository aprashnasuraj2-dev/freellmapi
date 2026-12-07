import { describe, expect, it } from 'vitest';
import { localOllamaSlot, tryAcquireLocalOllamaSlot } from '../../lib/local-ollama-slot.js';

describe('native local Ollama slot', () => {
  it('serializes inference and warm-up across tags while isolating ports', () => {
    const first = tryAcquireLocalOllamaSlot(11434, 'first', 'inference')!;
    const other = tryAcquireLocalOllamaSlot(11435, 'other', 'warm')!;
    try {
      expect(localOllamaSlot(11434)).toEqual({ tag: 'first', kind: 'inference' });
      expect(tryAcquireLocalOllamaSlot(11434, 'second', 'warm')).toBeUndefined();
      expect(localOllamaSlot(11435)).toEqual({ tag: 'other', kind: 'warm' });
      first();
      const next = tryAcquireLocalOllamaSlot(11434, 'second', 'warm')!;
      try {
        first();
        expect(localOllamaSlot(11434)).toEqual({ tag: 'second', kind: 'warm' });
      } finally { next(); }
    } finally { first(); other(); }
    expect(localOllamaSlot(11434)).toBeUndefined();
    expect(localOllamaSlot(11435)).toBeUndefined();
  });
});
