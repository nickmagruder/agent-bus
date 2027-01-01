import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * `install-task.ps1 -Update` in Windows PowerShell 5.1, against a temporary
 * checkout, origin and data folder. Git is real. npm is a stand-in on PATH,
 * and every command that reads or changes processes and scheduled tasks is a
 * PowerShell function, so nothing here reaches a real broker or task.
 */
const scripts = path.resolve(import.meta.dirname, '../../scripts');
const PULLED = '2026-01-01T12:00:00Z';
const STARTED = '2026-01-02T12:00:00Z';
const PULLED_AGAIN = '2026-01-03T12:00:00Z';

let root: string;
let seed: string;
let app: string;
let data: string;
let backups: string;
let oldCommit: string;
let newCommit: string;

function git(cwd: string, args: string[], date = PULLED): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...gitEnv(), GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  }).trim();
}

const gitEnv = () => ({
  GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
});

/** Commits a lockfile wanting `version` of the one package, and pushes it. */
function release(version: string): string {
  const lock = { packages: { '': {}, 'node_modules/dep': { version } } };
  writeFileSync(path.join(seed, 'package-lock.json'), JSON.stringify(lock));
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-qm', `Release ${version}`]);
  git(seed, ['push', '-q', 'origin', 'main']);
  return git(seed, ['rev-parse', 'HEAD']);
}

const FAKE_NPM = `
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const mode = process.env.FAKE_NPM ?? '';
const args = process.argv.slice(2).join(' ');
appendFileSync(process.env.FAKE_NPM_LOG, args + '\\n');
if (mode === 'fail' || (mode === 'fail-workers' && args !== 'ci')) process.exit(7);
const dir = args === 'ci' ? '.' : 'workers/claude-acp';
const lock = JSON.parse(readFileSync(dir + '/package-lock.json', 'utf8'));
const version = mode === 'stale' ? '0.0.1' : lock.packages['node_modules/dep'].version;
mkdirSync(dir + '/node_modules/dep', { recursive: true });
writeFileSync(dir + '/node_modules/dep/package.json', JSON.stringify({ version }));
if (mode === 'rewrite-lock') writeFileSync('package-lock.json', JSON.stringify(lock, null, 1));
`;

interface Options {
  args?: string;
  npm?: string;
  /** Command line of a running node process, or null for none. */
  broker?: string | null;
  /** The process survives Stop-Process. */
  stuck?: boolean;
  /** Extra PowerShell, run after the stand-ins are defined. */
  extra?: string;
}

interface Run {
  output: string;
  error: string;
  /** What was called, in order: stop <pid>, unregister, register, start. */
  calls: string[];
  npm: string[];
}

const LAUNCHER = 888888;
const BROKER = 999999;
const STOPPED = [`stop ${LAUNCHER}`, `stop ${BROKER}`, 'unregister'];

/**
 * Replaces a command with one that fails like the real module functions, which
 * the script's $ErrorActionPreference doesn't reach. It must stay a function in
 * this scope: anything less lets the real command through.
 */
const moduleFailure = (command: string, category = 'NotSpecified') => `function ${command} {
  [CmdletBinding()] param($TaskName, $InputObject, $LiteralPath, $Algorithm, [switch]$Force, [switch]$Confirm)
  if (-not $PSBoundParameters.ContainsKey('ErrorAction')) { $ErrorActionPreference = 'Continue' }
  Write-Error 'access denied' -Category ${category}
}`;

function update(options: Options = {}): Run {
  const { args = '-Update', npm = '', stuck = false, extra = '' } = options;
  const broker =
    options.broker === undefined ? `node ${app}\\src\\broker\\main.ts` : options.broker;
  const npmLog = path.join(root, 'npm.log');
  const calls = path.join(root, 'calls.log');
  const errorFile = path.join(root, 'error.txt');
  for (const file of [npmLog, calls, errorFile]) writeFileSync(file, '');
  const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;
  const command = `
    $ErrorActionPreference = 'Stop'
    # No other module can load, so the real scheduled-task commands don't exist
    # here: a missing stand-in is an error, never a change to this computer.
    Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility
    $global:PSModuleAutoLoadingPreference = 'None'
    $env:PSModulePath = ''
    if (Get-Command Register-ScheduledTask -ErrorAction SilentlyContinue) { throw 'the real scheduled-task commands are reachable' }
    $global:Broker = ${broker === null ? '$null' : quote(broker)}
    function Write-Call($Text) { Add-Content -LiteralPath ${quote(calls)} -Value $Text }
    $global:Launcher = ${options.broker === undefined ? quote(`powershell -File ${app}\\scripts\\run-broker.ps1`) : '$null'}
    function Get-CimInstance {
      if ("$args" -match 'powershell\\.exe' -and $global:Launcher) {
        [pscustomobject]@{ ProcessId = ${LAUNCHER}; CommandLine = $global:Launcher }
      }
      if ("$args" -match 'node\\.exe' -and $global:Broker) {
        [pscustomobject]@{ ProcessId = ${BROKER}; CommandLine = $global:Broker; CreationDate = [datetime]${quote(STARTED)} }
      }
    }
    function Get-ScheduledTask { [pscustomobject]@{ TaskName = 'stand-in' } }
    function Stop-ScheduledTask { }
    function Get-ItemProperty { [pscustomobject]@{ AGENT_BUS_DATA_DIR = ${quote(data)}; AGENT_BUS_PORT = '50123' } }
    # A launcher that is still there starts the broker again.
    function Stop-Process($Id, [switch]$Force) {
      Write-Call "stop $Id"
      if (${stuck ? '$true' : '$false'}) { return }
      if ($Id -eq ${LAUNCHER}) { $global:Launcher = $null } elseif (-not $global:Launcher) { $global:Broker = $null }
    }
    function Wait-Process { }
    function New-ScheduledTaskAction { 'stand-in' }
    function New-ScheduledTaskTrigger { 'stand-in' }
    function New-ScheduledTaskSettingsSet { 'stand-in' }
    function New-ScheduledTaskPrincipal { 'stand-in' }
    function New-ScheduledTask { 'stand-in' }
    function Unregister-ScheduledTask { Write-Call 'unregister' }
    function Register-ScheduledTask { Write-Call 'register' }
    function Start-ScheduledTask { Write-Call 'start' }
    ${extra}
    try { & ${quote(path.join(app, 'scripts', 'install-task.ps1'))} ${args} }
    catch { Set-Content -LiteralPath ${quote(errorFile)} -Value $_.Exception.Message -Encoding UTF8 }
  `;
  const env: NodeJS.ProcessEnv = {
    // Windows environment names ignore case: drop PATH in any spelling.
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'),
    ),
    ...gitEnv(),
    PATH: `${path.join(root, 'bin')};${process.env.PATH ?? ''}`,
    AGENT_BUS_DATA_DIR: data,
    // As in a window opened before the port changed: the script must not use it.
    AGENT_BUS_PORT: '50999',
    FAKE_NPM: npm,
    FAKE_NPM_LOG: npmLog,
  };
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
    { encoding: 'utf8', env, input: `& {${command}}\n\n` },
  );
  expect(result.status, result.stderr).toBe(0);
  const lines = (file: string) => readFileSync(file, 'utf8').split(/\r?\n/u).filter(Boolean);
  return {
    output: result.stdout,
    error: readFileSync(errorFile, 'utf8').replace('\uFEFF', '').trim(),
    calls: lines(calls),
    npm: lines(npmLog),
  };
}

const head = () => git(app, ['rev-parse', 'HEAD']);
const madeBackups = () =>
  existsSync(backups) ? readdirSync(backups).filter((name) => name.startsWith('update-')) : [];
const readBackup = (name: string, file: string) =>
  readFileSync(path.join(backups, name, file), 'utf8').trim();

function addBackup(name: string, files: string[] = ['bus.db', 'commit.txt']): void {
  mkdirSync(path.join(backups, name), { recursive: true });
  for (const file of files) writeFileSync(path.join(backups, name, file), `old ${name}`);
}

const databaseFiles = () =>
  readdirSync(data)
    .filter((name) => name.startsWith('bus.db'))
    .map((name) => [name, readFileSync(path.join(data, name), 'utf8')]);

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "agent-bus update's-")));
  seed = path.join(root, 'seed');
  app = path.join(root, 'app');
  data = path.join(root, 'data');
  backups = path.join(data, 'backups');
  writeFileSync(
    path.join(root, 'gitconfig'),
    '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n',
  );

  mkdirSync(path.join(root, 'bin'));
  writeFileSync(path.join(root, 'bin', 'fake-npm.mjs'), FAKE_NPM);
  writeFileSync(path.join(root, 'bin', 'npm.cmd'), '@node "%~dp0fake-npm.mjs" %*\r\n');

  git(root, ['init', '-q', '--bare', 'origin.git']);
  git(root, ['clone', '-q', 'origin.git', 'seed']);
  mkdirSync(path.join(seed, 'scripts'));
  for (const file of ['install-task.ps1', 'check-packages.ts']) {
    cpSync(path.join(scripts, file), path.join(seed, 'scripts', file));
  }
  mkdirSync(path.join(seed, 'workers', 'claude-acp'), { recursive: true });
  writeFileSync(
    path.join(seed, 'workers', 'claude-acp', 'package-lock.json'),
    JSON.stringify({ packages: { 'node_modules/dep': { version: '5.0.0' } } }),
  );
  writeFileSync(path.join(seed, '.gitignore'), 'node_modules/\n');
  writeFileSync(path.join(seed, 'package.json'), '{"type":"module"}');
  oldCommit = release('1.0.0');
  git(root, ['clone', '-q', 'origin.git', 'app']);
  newCommit = release('2.0.0');

  mkdirSync(data);
  for (const name of ['bus.db', 'bus.db-wal', 'bus.db-shm']) {
    writeFileSync(path.join(data, name), `live ${name}`);
  }
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('install-task.ps1 -Update', () => {
  it('stops, backs up, updates, installs and starts, in that order', () => {
    const before = databaseFiles();
    const run = update();
    expect(run).toMatchObject({ error: '', calls: [...STOPPED, 'register', 'start'], npm: ['ci'] });
    expect(head()).toBe(newCommit);
    expect(git(app, ['status', '--porcelain'])).toBe('');
    expect(databaseFiles()).toEqual(before);

    const [name = ''] = madeBackups();
    expect(name).toMatch(/^update-\d{4}-\d{2}-\d{2}-\d{6}$/u);
    expect(readBackup(name, 'commit.txt')).toBe(oldCommit);
    expect(readBackup(name, 'bus.db-wal')).toBe('live bus.db-wal');
    expect(readdirSync(path.join(backups, name)).sort()).toEqual([
      'bus.db',
      'bus.db-shm',
      'bus.db-wal',
      'commit.txt',
    ]);
    expect(run.output).toContain('agent-bus broker listening');
    expect(run.output).toMatch(
      /Invoke-RestMethod "http:\/\/127\.0\.0\.1:50123\/health" -Headers @\{ Authorization = "Bearer \$env:AGENT_BUS_TOKEN_CLAUDE" \}/u,
    );
  });

  it('reinstalls and checks the worker packages when they are installed', () => {
    const worker = path.join(app, 'workers', 'claude-acp');
    mkdirSync(path.join(worker, 'node_modules'));
    // No port in the Windows settings: the health command uses the default.
    const run = update({
      extra: `function Get-ItemProperty { [pscustomobject]@{ AGENT_BUS_DATA_DIR = $env:AGENT_BUS_DATA_DIR } }`,
    });
    expect(run).toMatchObject({ error: '', npm: ['ci', 'run workers:install'] });
    expect(run.output).toContain('http://127.0.0.1:47823/health');
    expect(run.output).toContain(`packages match the lockfile: ${worker}`);
  });

  it('names the commit the broker started from, not one pulled since', () => {
    git(app, ['pull', '-q', '--ff-only'], PULLED_AGAIN);
    expect(update().error).toBe('');
    expect(readBackup(madeBackups()[0] ?? '', 'commit.txt')).toBe(oldCommit);
  });

  it('dates a stopped broker by the last write to its database', () => {
    git(app, ['pull', '-q', '--ff-only'], PULLED_AGAIN);
    for (const [name = ''] of databaseFiles()) {
      utimesSync(path.join(data, name), new Date(STARTED), new Date(STARTED));
    }
    const run = update({ broker: null });
    expect(run).toMatchObject({ error: '', calls: ['unregister', 'register', 'start'] });
    expect(readBackup(madeBackups()[0] ?? '', 'commit.txt')).toBe(oldCommit);
  });

  it('registers the task at normal priority, not the default background one', () => {
    const extra = `function New-ScheduledTaskSettingsSet([int]$Priority) { Write-Call "priority $Priority"; 'stand-in' }`;
    const run = update({ extra });
    expect(run).toMatchObject({
      error: '',
      calls: [...STOPPED, 'priority 5', 'register', 'start'],
    });
  });

  it('goes ahead when no task is registered, as after a failed update', () => {
    const extra = moduleFailure('Get-ScheduledTask', 'ObjectNotFound');
    const run = update({ broker: null, extra });
    expect(run).toMatchObject({ error: '', calls: ['register', 'start'] });
  });

  it('changes nothing with -WhatIf', () => {
    const run = update({ args: '-Update -WhatIf' });
    expect(run).toMatchObject({ error: '', calls: [], npm: [] });
    expect(run.output).toContain('What if');
    expect(head()).toBe(oldCommit);
    expect(existsSync(backups)).toBe(false);
  });

  it('backs up rows that are only in the WAL of a killed broker', () => {
    for (const [name = ''] of databaseFiles()) rmSync(path.join(data, name));
    const script = `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
      db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('kept')");
      process.kill(process.pid, 'SIGKILL');`;
    spawnSync('node', ['-e', script, path.join(data, 'bus.db')]);
    expect(readFileSync(path.join(data, 'bus.db-wal')).length).toBeGreaterThan(0);
    expect(update().error).toBe('');
    const db = new DatabaseSync(path.join(backups, madeBackups()[0] ?? '', 'bus.db'));
    expect(db.prepare('SELECT x FROM t').get()).toEqual({ x: 'kept' });
    db.close();
  });

  it('works when the caller redirects all output', () => {
    const run = update({ args: '-Update *>&1 | Out-String' });
    expect(run.error).toBe('');
    expect(run.calls).toContain('start');
  });
});

describe('install-task.ps1 -Update refusals', () => {
  const refusals: [string, () => Options | undefined, string][] = [
    [
      'a changed file',
      () => void writeFileSync(path.join(app, 'package.json'), '{}'),
      'uncommitted',
    ],
    ['an untracked file', () => void writeFileSync(path.join(app, 'new.txt'), ''), 'uncommitted'],
    ['another branch', () => void git(app, ['switch', '-qc', 'topic']), "is on 'topic'"],
    ['a detached HEAD', () => void git(app, ['switch', '-q', '--detach']), "is on 'HEAD'"],
    [
      'a commit origin lacks',
      () => void git(app, ['commit', '-q', '--allow-empty', '-m', 'Local']),
      "commit(s) that origin doesn't",
    ],
    [
      'a broker started by hand',
      () => ({ broker: 'node --disable-warning=ExperimentalWarning src/broker/main.ts' }),
      "a broker the task didn't start",
    ],
    ['no database', () => void rmSync(path.join(data, 'bus.db')), 'no bus.db'],
    [
      'an unreachable origin',
      () => void rmSync(path.join(root, 'origin.git'), { recursive: true }),
      'exited with code',
    ],
    [
      'a data folder the task does not use',
      () => ({
        extra: `function Get-ItemProperty { [pscustomobject]@{ AGENT_BUS_DATA_DIR = 'C:\\other' } }`,
      }),
      'environment settings say C:\\other',
    ],
    [
      'a machine-wide data folder this window does not use',
      () => ({
        extra: `function Get-ItemProperty($LiteralPath) { if ($LiteralPath -like 'HKLM:*') { [pscustomobject]@{ AGENT_BUS_DATA_DIR = 'C:\\machine' } } }`,
      }),
      'environment settings say C:\\machine',
    ],
    [
      'a failed task lookup',
      () => ({ extra: moduleFailure('Get-ScheduledTask') }),
      "can't look up the scheduled task: access denied",
    ],
    ['another action', () => ({ args: '-Update -Restart' }), "can't be combined"],
  ];

  it.each(refusals)('refuses %s before touching the broker', (_name, arrange, message) => {
    const options = arrange();
    const start = head();
    const run = update(options);
    expect(run.error).toContain(message);
    if (!options?.args) expect(run.error).toContain('The broker was not touched');
    expect(run.calls).toEqual([]);
    expect(run.npm).toEqual([]);
    expect(head()).toBe(start);
    expect(madeBackups()).toEqual([]);
  });
});

describe('install-task.ps1 -Update failures', () => {
  it('stops before the backup when the broker survives', () => {
    const run = update({ stuck: true });
    expect(run.error).toContain('Update stopped at: stop the broker');
    expect(run.error).toContain('install-task.ps1 -StartNow');
    expect(madeBackups()).toEqual([]);
    expect(head()).toBe(oldCommit);
    expect(run.calls).not.toContain('start');
  });

  it('stops before the backup when something else has the database open', () => {
    const file = path.join(data, 'bus.db').replaceAll("'", "''");
    const run = update({
      extra: `$global:Held = [IO.File]::Open('${file}', 'Open', 'ReadWrite', 'ReadWrite')`,
    });
    expect(run.error).toContain('Update stopped at: stop the broker');
    expect(madeBackups()).toEqual([]);
    expect(run.calls).toEqual(STOPPED);
  });

  it('does not take two failed hashes for a verified backup', () => {
    const run = update({ extra: moduleFailure('Get-FileHash') });
    expect(run.error).toContain('Update stopped at: back up the database');
    expect(run.error).toContain('access denied');
    expect(head()).toBe(oldCommit);
  });

  it.each([
    ['Unregister', 'stop the broker', 'may be stopped'],
    ['Register', 'start the broker', 'may not be running'],
    ['Start', 'start the broker', 'may not be running'],
  ])('stops when %s-ScheduledTask reports an error', (verb, step, state) => {
    for (const day of ['01', '02', '03']) addBackup(`update-2025-01-${day}-000000`);
    const run = update({ extra: moduleFailure(`${verb}-ScheduledTask`) });
    expect(run.error).toContain(`Update stopped at: ${step}`);
    expect(run.error).toContain('access denied');
    expect(run.error).toContain(state);
    expect(run.calls).not.toContain('start');
    expect(madeBackups()).toHaveLength(verb === 'Unregister' ? 3 : 4);
  });

  it('stops before the pull when a copy differs from the database', () => {
    const run = update({
      extra: `function Copy-Item($LiteralPath, $Destination) {
        Set-Content -LiteralPath (Join-Path $Destination (Split-Path $LiteralPath -Leaf)) -Value 'torn'
      }`,
    });
    expect(run.error).toContain('Update stopped at: back up the database');
    expect(run.error).toContain('The broker is stopped');
    expect(run.error).toContain('install-task.ps1 -StartNow');
    expect(madeBackups().every((name) => name.endsWith('.partial'))).toBe(true);
    expect(head()).toBe(oldCommit);
    expect(run.npm).toEqual([]);
    expect(run.calls).toEqual(STOPPED);
  });

  it("doesn't suggest starting newer code when there is no backup", () => {
    git(app, ['pull', '-q', '--ff-only'], PULLED_AGAIN);
    const run = update({ extra: `function Copy-Item { throw 'disk full' }` });
    expect(run.error).toContain('disk full');
    expect(run.error).toContain("Don't start it yet");
    expect(run.error).not.toContain('-StartNow');
  });

  it('stops before the install when the code cannot be updated', () => {
    // git refuses to change the checkout while this file exists.
    writeFileSync(path.join(app, '.git', 'index.lock'), '');
    const run = update();
    expect(run.error).toContain('Update stopped at: update the code');
    expect(run.error).toContain('The broker is stopped');
    expect(run.error).toContain(path.join(backups, madeBackups()[0] ?? 'none'));
    expect(run.npm).toEqual([]);
    expect(run.calls).toEqual(STOPPED);
  });

  it.each([
    ['npm ci fails', 'fail', 'install packages'],
    ['the worker install fails', 'fail-workers', 'install worker packages'],
    ['an installed version differs', 'stale', 'check the packages against the lockfile'],
    [
      'the install rewrites the lockfile',
      'rewrite-lock',
      'check the packages against the lockfile',
    ],
  ])('does not start the broker when %s', (_name, npm, step) => {
    mkdirSync(path.join(app, 'workers', 'claude-acp', 'node_modules'));
    addBackup('update-2025-01-01-000000');
    addBackup('update-2025-01-02-000000');
    addBackup('update-2025-01-03-000000');
    const run = update({ npm });
    expect(run.error).toContain(`Update stopped at: ${step}`);
    expect(run.error).toContain('The broker is stopped');
    expect(run.error).toContain('verified backup in');
    expect(run.calls).toEqual(STOPPED);
    // Nothing is deleted until an update has gone through.
    expect(madeBackups()).toHaveLength(4);
  });

  it('keeps the right commit when run again after a failed install', () => {
    git(app, ['pull', '-q', '--ff-only'], PULLED_AGAIN);
    expect(update({ npm: 'fail' }).error).toContain('install packages');
    // The database was last written after the pull, so its date alone would
    // name the new commit.
    expect(update({ broker: null }).error).toBe('');
    expect(madeBackups().map((name) => readBackup(name, 'commit.txt'))).toEqual([
      oldCommit,
      oldCommit,
    ]);
  });

  it('says what an earlier failed update left behind', () => {
    git(app, ['pull', '-q', '--ff-only'], PULLED_AGAIN);
    update({ npm: 'fail' });
    const [first = 'none'] = madeBackups();
    const copy = update({ broker: null, extra: `function Copy-Item { throw 'disk full' }` });
    expect(copy.error).toContain(`${path.join(backups, first)} matches the database`);
    rmSync(path.join(root, 'origin.git'), { recursive: true });
    expect(update({ broker: null }).error).toContain("The task's broker is not running");
    expect(update().error).toContain("The task's broker is running");
  });

  it('says the broker was started when an old backup cannot be deleted', () => {
    for (const day of ['01', '02', '03']) addBackup(`update-2025-01-${day}-000000`);
    const run = update({ extra: `function Remove-Item { throw 'in use' }` });
    expect(run.error).toContain('Update stopped at: delete old backups');
    expect(run.error).toContain('the broker was started');
    expect(run.calls).toContain('start');
  });
});

describe('install-task.ps1 -Update retention', () => {
  it('keeps the last three of its own backups and everything else', () => {
    for (const day of ['01', '02', '03', '04']) addBackup(`update-2025-01-${day}-000000`);
    const others = [
      '2024-01-01-000000',
      'replaced-2024-01-01-000000',
      'update-2024-01-01-000000.partial',
      'update-2024-01-01-000000-keep',
      'update-notes',
    ];
    for (const name of others) addBackup(name);
    addBackup('update-2024-02-01-000000', ['bus.db', 'commit.txt', 'my-notes.txt']);
    addBackup('update-2024-02-02-000000', ['commit.txt']);
    writeFileSync(path.join(backups, 'update-2024-03-01-000000'), 'a file, not a folder');
    const before = databaseFiles();

    const run = update();
    expect(run.error).toBe('');
    const left = readdirSync(backups);
    const fresh = left.filter((name) => /^update-\d{4}-\d{2}-\d{2}-\d{6}$/u.test(name));
    expect(
      fresh
        .filter((name) => name > 'update-2025')
        .sort()
        .slice(0, -1),
    ).toEqual(['update-2025-01-03-000000', 'update-2025-01-04-000000']);
    expect(fresh.filter((name) => name > 'update-2025')).toHaveLength(3);
    expect(left).toEqual(
      expect.arrayContaining([
        ...others,
        'update-2024-02-01-000000',
        'update-2024-02-02-000000',
        'update-2024-03-01-000000',
      ]),
    );
    expect(databaseFiles()).toEqual(before);
  });
});
