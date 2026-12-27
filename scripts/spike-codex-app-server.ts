// Manual Windows preflight only. Never start a thread with an unproved bridge.
import { readFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { spawnInJob } from '../src/broker/workers/spawn.ts';

const file = process.argv[2];
if (
  !file ||
  !/^C:\\Program Files\\WindowsApps\\OpenAI\.Codex_[\w.]+\\app\\resources\\codex\.exe$/iu.test(file)
) {
  throw new Error('Supply the installed Windows desktop codex.exe absolute path');
}

const cwd = mkdtempSync(join(tmpdir(), 'rpc241-'));
async function run(file: string, args: string[]): Promise<string> {
  const worker = spawnInJob(
    { file, args },
    {
      cwd,
      env: {
        SystemRoot: process.env.SystemRoot,
        TEMP: cwd,
        TMP: cwd,
        CODEX_HOME: cwd,
        USERPROFILE: cwd,
      },
      secrets: [],
    },
  );
  let output = '';
  worker.stdout.setEncoding('utf8');
  worker.stdout.on('data', (chunk: string) => {
    output = (output + chunk).slice(0, 128);
  });
  worker.stdin.end();
  const timer = new AbortController();
  try {
    const result = await Promise.race([
      worker.exited,
      delay(30000, null, { signal: timer.signal }),
    ]);
    if (!result || result.code !== 0) throw new Error('Job preflight failed');
    return output.trim();
  } finally {
    timer.abort();
    await worker.killTree();
  }
}

try {
  const version = await run(file, ['--version']);
  if (!/^codex-cli [\d.a-z-]+$/iu.test(version)) throw new Error('Unexpected version');
  console.log(version);
  await run(file, ['app-server', 'generate-json-schema', '--out', cwd]);
  const names = readdirSync(cwd, { recursive: true, encoding: 'utf8' });
  const params = names.filter((name) =>
    /(?:Mcp\w+|ThreadStart|ThreadResume)Params\.json$/u.test(name),
  );
  if (!params.some((name) => name.endsWith('ThreadStartParams.json')))
    throw new Error('Incomplete schema');
  for (const name of params) {
    const schema = JSON.parse(readFileSync(join(cwd, name), 'utf8')) as {
      properties: Record<string, unknown>;
    };
    console.log(name, Object.keys(schema.properties).join(', '));
  }
  console.log('STOP: review the schema for a supported child-only route before live RPC.');
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
