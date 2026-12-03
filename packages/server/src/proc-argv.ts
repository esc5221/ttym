import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';

/**
 * A process's own argument vector, word for word.
 *
 * `ps -o command=` joins the words with spaces and, on macOS, prints bytes outside ASCII in vis(3) form
 * (`·` → `M-BM-7`), so a word that holds a space or a non-ASCII character cannot be told back from it. An agent
 * started with `--settings '{"…":"GPT-6.2 Sol (Codex)"}'` came back from sleep with that value cut at the first
 * space, and Claude Code read the piece as a file name (2026-12-03). The kernel keeps the vector itself:
 *
 *   Linux  /proc/<pid>/cmdline, the words separated by NUL
 *   macOS  sysctl KERN_PROCARGS2: argc, the executable path, then argc NUL-terminated words. Node has no binding,
 *          so a few lines of Python (ctypes) read it.
 *
 * → the words (argv[0] first), or null when they cannot be read (process gone, another user's process, no
 * Python); the caller then falls back to the `ps` line.
 */
export async function readArgv(pid: number, platform: NodeJS.Platform = process.platform): Promise<string[] | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === 'linux') {
    try {
      const raw = await readFile(`/proc/${pid}/cmdline`);
      const words = raw.toString('utf8').split('\0');
      if (words[words.length - 1] === '') words.pop();
      return words.length ? words : null;
    } catch { return null; }
  }
  if (platform === 'darwin') return darwinArgv(pid);
  return null;
}

// KERN_PROCARGS2 layout: int argc | exec path | NUL padding | argv[0..argc) each NUL-terminated | env …
const PY = `
import ctypes, json, struct, sys
libc = ctypes.CDLL(None)
pid = int(sys.argv[1])
size = ctypes.c_size_t(0)
argmax = ctypes.c_int(0)
sz = ctypes.c_size_t(ctypes.sizeof(argmax))
libc.sysctl((ctypes.c_int * 2)(1, 8), 2, ctypes.byref(argmax), ctypes.byref(sz), None, 0)
buf = ctypes.create_string_buffer(argmax.value)
size = ctypes.c_size_t(argmax.value)
if libc.sysctl((ctypes.c_int * 3)(1, 49, pid), 3, buf, ctypes.byref(size), None, 0) != 0:
    sys.exit(1)
data = buf.raw[:size.value]
argc = struct.unpack('i', data[:4])[0]
i = data.index(b'\\0', 4)
while i < len(data) and data[i] == 0:
    i += 1
words = []
while len(words) < argc and i < len(data):
    j = data.index(b'\\0', i)
    words.append(data[i:j].decode('utf-8', 'replace'))
    i = j + 1
sys.stdout.write(json.dumps(words))
`;

// launchd starts the server with a short PATH: look in the usual places too. /usr/bin/python3 last, because without
// the command line tools it is a stub that opens an install dialog instead of running.
const PYTHONS = ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', 'python3', '/usr/bin/python3'];

function darwinArgv(pid: number): Promise<string[] | null> {
  return new Promise((resolve) => {
    const tryAt = (k: number) => {
      if (k >= PYTHONS.length) { resolve(null); return; }
      execFile(PYTHONS[k]!, ['-c', PY, String(pid)], { timeout: 4000, maxBuffer: 4 << 20 }, (err, stdout) => {
        if (err) {
          // a missing interpreter: try the next one; a process that is gone or not ours: no point
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') { tryAt(k + 1); return; }
          resolve(null); return;
        }
        try {
          const words = JSON.parse(stdout) as unknown;
          resolve(Array.isArray(words) && words.length && words.every((w) => typeof w === 'string') ? words as string[] : null);
        } catch { resolve(null); }
      });
    };
    tryAt(0);
  });
}

/**
 * Undo the vis(3) encoding macOS `ps` applies to bytes outside printable ASCII when it runs without a UTF-8 locale (the
 * server under launchd): `M-x` is x with the high bit set, `M^x` a control character with it (`M^?` is 0xff). Decoded as
 * UTF-8 afterwards, so `M-BM-7` is `·` and `M-mM^UM^\M-kM-#M-0` is `한룰` again (both measured with LC_ALL=C).
 * Only for the fallback path (the `ps` line); a vector from readArgv is never encoded.
 */
export function unvis(s: string): string {
  if (!/M[-^]/.test(s)) return s;
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === 'M' && i + 2 < s.length && (s[i + 1] === '-' || s[i + 1] === '^')) {
      const x = s.charCodeAt(i + 2);
      bytes.push(s[i + 1] === '-' ? x | 0x80 : (x === 0x3f ? 0x7f : x & 0x1f) | 0x80);
      i += 2;
      continue;
    }
    bytes.push(...Buffer.from(s[i]!, 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}
