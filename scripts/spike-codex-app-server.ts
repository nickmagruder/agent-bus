// Manual Windows preflight only. Never start a thread with an unproved bridge.
import { mkdirSync, readFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { identityExitCode, probe } from './codex-identity.ts';
import { spawnInJob } from '../src/broker/workers/spawn.ts';

const file = process.argv[2] ?? '';
if (
  !file ||
  !/^C:\\Program Files\\WindowsApps\\OpenAI\.Codex_[\w.]+\\app\\resources\\codex\.exe$/iu.test(file)
) {
  throw new Error('Supply the installed Windows desktop codex.exe absolute path');
}

async function identity(mode: 'keyring' | 'default') {
  const root = mkdtempSync(join(tmpdir(), 'rpc241-'));
  const home = join(root, 'home');
  const work = join(root, 'work');
  const temp = join(root, 'tmp');
  try {
    for (const dir of [home, work, temp]) mkdirSync(dir);
    const args =
      mode === 'keyring'
        ? ['-c', 'cli_auth_credentials_store="keyring"', 'app-server']
        : ['app-server'];
    const worker = spawnInJob(
      { file, args },
      {
        cwd: work,
        env: {
          SystemRoot: process.env.SystemRoot,
          TEMP: temp,
          TMP: temp,
          CODEX_HOME: home,
          USERPROFILE: home,
        },
        secrets: [],
      },
    );
    const timer = new AbortController();
    try {
      worker.stdin.on('error', () => {
        /* No reply means the result stays unknown. */
      });
      const timeout = delay(30000, 'unknown' as const, { signal: timer.signal });
      worker.stdin.write(
        JSON.stringify({
          id: 1,
          method: 'initialize',
          params: { clientInfo: { name: 'agent-bus-spike', version: '0.0.0' } },
        }) + '\n',
      );
      const lines = createInterface({ input: worker.stdout });
      const reply = probe(
        lines,
        () => {
          worker.stdin.write('{"method":"initialized"}\n');
          worker.stdin.write('{"id":2,"method":"account/read","params":{"refreshToken":false}}\n');
        },
        () => {
          worker.stdin.end();
        },
      );
      const verdict = await Promise.race([reply, timeout]);
      console.log(mode, verdict);
      return verdict;
    } finally {
      timer.abort();
      await worker.killTree();
      await worker.exited;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
  if (process.argv[3] === '--identity') {
    process.exitCode = await identityExitCode(identity);
  } else {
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
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
