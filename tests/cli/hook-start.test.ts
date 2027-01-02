import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** Prints every module the process loaded from `node_modules`, as it exits. */
const PROBE = `
import { registerHooks } from 'node:module';
const loaded = [];
registerHooks({
  load(url, context, nextLoad) {
    if (url.includes('/node_modules/')) loaded.push(url);
    return nextLoad(url, context);
  },
});
process.on('exit', () => process.stderr.write('packages: ' + JSON.stringify(loaded)));
`;

// The app's hook limit includes starting the process, and on a busy computer
// loading packages (`zod` above all) is most of that (#511).
describe('what the hook processes load at start', () => {
  it.each([
    ['hook.ts', ['claude'], 'hook payload is not JSON'],
    // With no transcript to read it ends in an error, after its imports.
    ['session-tokens.ts', [], ''],
  ])('%s loads no package', (script, args, note) => {
    const path = fileURLToPath(new URL(`../../src/cli/${script}`, import.meta.url));
    const probe = `data:text/javascript,${encodeURIComponent(PROBE)}`;
    const { stderr } = spawnSync(process.execPath, ['--import', probe, path, ...args], {
      input: 'not JSON',
      encoding: 'utf8',
      env: { ...process.env, AGENT_BUS_TOKEN_CLAUDE: 'test', AGENT_BUS_WORKER_HOOK_SKIP: '' },
    });
    expect(stderr).toContain(note);
    expect(stderr).toContain('packages: []');
  });
});
