import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { readArgv, unvis } from './proc-argv.js';

describe('readArgv', () => {
  it("reads a live process's words exactly: spaces and non-ASCII inside one word stay one word", async () => {
    const value = '{"label":"GPT-6.2 Sol (Codex)","d":"a · b"}';
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)', '--', '--settings', value, 'two words'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 200));
      const words = await readArgv(child.pid!);
      if (process.platform !== 'darwin' && process.platform !== 'linux') { expect(words).toBeNull(); return; }
      expect(words).not.toBeNull();
      expect(words!.slice(-3)).toEqual(['--settings', value, 'two words']);
    } finally { child.kill(); }
  });

  it('null for a process that does not exist', async () => {
    expect(await readArgv(2 ** 30)).toBeNull();
    expect(await readArgv(-1)).toBeNull();
  });
});

describe('unvis', () => {
  it("decodes macOS ps's vis(3) bytes back to UTF-8", () => {
    expect(unvis('a M-BM-7 b')).toBe('a · b');
    expect(unvis('M-mM^UM^\\M-kM-#M-0 M-BM-7 x')).toBe('한룰 · x'); // /bin/ps -o command= under LC_ALL=C
    expect(unvis('plain --model fable')).toBe('plain --model fable');
  });
});
