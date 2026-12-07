import { describe, expect, it } from 'vitest';
import { desktopIdentity } from './build-channel.js';

describe('desktop build channel isolation', () => {
  it('uses distinct installer identities, data directories and ports', () => {
    const stable = desktopIdentity(false);
    const experimental = desktopIdentity(true);
    expect(stable).toMatchObject({ appId: 'com.freellmapi.desktop', dataDirectory: 'FreeLLMAPI', defaultPort: 31415 });
    expect(experimental).toMatchObject({ appId: 'com.freellmapi.experimental', dataDirectory: 'FreeLLMAPI Experimental', defaultPort: 31416 });
    for (const field of ['name','appId','dataDirectory','defaultPort'] as const) expect(experimental[field]).not.toBe(stable[field]);
    expect(Object.isFrozen(experimental)).toBe(true);
  });
});
