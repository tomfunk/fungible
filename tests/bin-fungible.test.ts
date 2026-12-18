import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('bin/fungible', () => {
  it('points tsx at the package tsconfig when started from another directory', () => {
    const shimDir = mkdtempSync(path.join(tmpdir(), 'fungible-bin-'));
    const shim = path.join(shimDir, 'node');
    writeFileSync(
      shim,
      '#!/usr/bin/env bash\n' +
        'if [ "$1" = "--no-warnings" ] && [ "$2" = "-e" ]; then\n' +
        '  echo "/stub/tsx/esm"\n' +
        '  exit 0\n' +
        'fi\n' +
        'echo "TSX_TSCONFIG_PATH=${TSX_TSCONFIG_PATH:-}"\n'
    );
    chmodSync(shim, 0o755);

    const out = execFileSync('bash', [path.join(repoRoot, 'bin/fungible'), '--demo'], {
      cwd: tmpdir(),
      env: { ...process.env, PATH: `${shimDir}:${process.env.PATH}` },
      encoding: 'utf8',
    });

    expect(out).toContain(`TSX_TSCONFIG_PATH=${path.join(repoRoot, 'tsconfig.json')}`);
  });
});
