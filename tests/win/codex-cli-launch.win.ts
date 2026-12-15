import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const launcher = path.resolve(import.meta.dirname, '../../scripts/run-codex-cli.ps1');

describe('the attended Codex CLI launcher', () => {
  it('passes --no-daemon and limits the CLI marker to the Codex invocation', () => {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `
          $ErrorActionPreference = 'Stop'
          $env:AGENT_BUS_HOOK_SURFACE = 'desktop'
          function codex {
            [pscustomobject]@{ surface = $env:AGENT_BUS_HOOK_SURFACE; argv = $args }
          }
          $ordinary = codex -m example
          $launched = & '${launcher.replaceAll("'", "''")}' -m example
          [pscustomobject]@{
            ordinary = $ordinary
            launched = $launched
            after = $env:AGENT_BUS_HOOK_SURFACE
          } | ConvertTo-Json -Compress -Depth 5
        `,
      ],
      { encoding: 'utf8' },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout) as unknown).toEqual({
      ordinary: { surface: 'desktop', argv: ['-m', 'example'] },
      launched: { surface: 'cli', argv: ['--no-daemon', '-m', 'example'] },
      after: 'desktop',
    });
  });

  it('restores an absent marker when the Codex command throws', () => {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `
          $ErrorActionPreference = 'Stop'
          $env:AGENT_BUS_HOOK_SURFACE = $null
          function codex { throw "Codex failed with marker $env:AGENT_BUS_HOOK_SURFACE" }
          try { & '${launcher.replaceAll("'", "''")}' } catch { $_.Exception.Message }
          if ($null -eq $env:AGENT_BUS_HOOK_SURFACE) { 'marker absent' }
        `,
      ],
      { encoding: 'utf8' },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split(/\r?\n/u)).toEqual([
      'Codex failed with marker cli',
      'marker absent',
    ]);
  });
});
