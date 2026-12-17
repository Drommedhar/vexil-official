import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getUnixFallbackBinDirs } from '../src/process/processRegistry.js';

describe('macOS / Unix fallback binary resolution directories', () => {
  it('includes Homebrew, /usr/local/bin, and user CLI locations', () => {
    const dirs = getUnixFallbackBinDirs('/Users/testuser');
    expect(dirs).toContain('/opt/homebrew/bin');
    expect(dirs).toContain('/usr/local/bin');
    expect(dirs).toContain(path.join('/Users/testuser', '.local', 'bin'));
    expect(dirs).toContain(path.join('/Users/testuser', '.volta', 'bin'));
    expect(dirs).toContain(path.join('/Users/testuser', '.lmstudio', 'bin'));
  });
});
