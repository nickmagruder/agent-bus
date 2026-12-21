import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { App } from '@slack/bolt';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as http from '../../../src/broker/http.ts';
import { silentLogger } from '../../../src/broker/log.ts';
import { startBroker } from '../../../src/broker/main.ts';
import {
  resolveWorkerRepos,
  WorkerRepos,
  WorkerReposError,
  type WorkerRepoFs,
} from '../../../src/broker/workers/repos.ts';
import { FakeSlack, TOKENS, USER_ID } from '../fakes.ts';

const HOME = 'C:\\Users\\me';

/** A fake disk: `folders` exist as folders, `files` as files; `links` map a path to its target. */
function fakeFs(
  folders: readonly string[],
  files: readonly string[] = [],
  links: Record<string, string> = {},
): WorkerRepoFs {
  const key = (p: string) => p.toLowerCase().replace(/[\\/]+$/, '') || p;
  const real = (p: string) => {
    const target = links[key(p)] ?? p;
    const found = [...folders, ...files].find((f) => key(f) === key(target));
    if (found === undefined) throw new Error('ENOENT');
    return found;
  };
  return {
    realpath: real,
    isDirectory: (p) => folders.some((f) => key(f) === key(p)),
  };
}

describe('resolveWorkerRepos', () => {
  let base: string;
  let target: string;
  let link: string;

  beforeAll(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), 'agent-bus-repos-')));
    target = path.join(base, 'Agent-Bus');
    await mkdir(target);
    link = path.join(base, 'via-junction');
    await symlink(target, link, 'junction');
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('realpaths each entry: a junction and a trailing separator map to the target', () => {
    const repos = resolveWorkerRepos([`${link}${path.sep}`], undefined, HOME);
    expect(repos).toEqual([{ root: target, project: 'agent-bus' }]);
  });

  it('takes the case of the folder on disk, not of the entry', () => {
    const fs = fakeFs(['C:\\Repos\\Agent-Bus']);
    expect(resolveWorkerRepos(['c:\\repos\\agent-bus\\'], fs, HOME)).toEqual([
      { root: 'C:\\Repos\\Agent-Bus', project: 'agent-bus' },
    ]);
  });

  it('refuses a missing path', () => {
    expect(() => resolveWorkerRepos(['C:\\repos\\gone'], fakeFs([]), HOME)).toThrow(
      'AGENT_BUS_WORKER_REPOS: C:\\repos\\gone does not exist',
    );
    // main.ts exits without a retry on this class.
    expect(() => resolveWorkerRepos(['C:\\repos\\gone'], fakeFs([]), HOME)).toThrow(
      WorkerReposError,
    );
  });

  it('refuses a file', () => {
    const fs = fakeFs([], ['C:\\repos\\notes.txt']);
    expect(() => resolveWorkerRepos(['C:\\repos\\notes.txt'], fs, HOME)).toThrow(
      'AGENT_BUS_WORKER_REPOS: C:\\repos\\notes.txt is not a folder',
    );
  });

  it.each([
    ['a drive root', 'C:\\'],
    ['the home folder', HOME],
    ['a folder above home', 'C:\\Users'],
  ])('refuses %s', (_what, entry) => {
    expect(() => resolveWorkerRepos([entry], fakeFs([entry]), HOME)).toThrow(
      `AGENT_BUS_WORKER_REPOS: ${entry} is too wide`,
    );
  });

  it('refuses a folder reached through a link to the home folder', () => {
    const fs = fakeFs([HOME], [], { 'c:\\repos\\home-link': HOME });
    expect(() => resolveWorkerRepos(['C:\\repos\\home-link'], fs, HOME)).toThrow(
      'AGENT_BUS_WORKER_REPOS: C:\\repos\\home-link is too wide',
    );
  });

  it.each([
    ['a mapped drive', 'Z:\\', '\\\\server\\share\\'],
    ['a link to a share', 'C:\\repos\\share', '\\\\server\\share\\repo'],
    ['a device path', 'C:\\repos\\dev', '\\\\?\\C:\\'],
  ])('refuses %s that resolves off a drive', (_what, entry, real) => {
    const fs = fakeFs([real], [], { [entry.toLowerCase().replace(/[\\/]+$/, '')]: real });
    for (const platform of ['win32', 'linux'] as const) {
      expect(() => resolveWorkerRepos([entry], fs, HOME, platform)).toThrow(
        `AGENT_BUS_WORKER_REPOS: ${entry} resolves to a network share or device path`,
      );
    }
  });

  it('refuses the home folder when the profile sits behind a junction', () => {
    const fs = fakeFs(['D:\\profiles\\me'], [], { 'c:\\users\\me': 'D:\\profiles\\me' });
    expect(() => resolveWorkerRepos(['D:\\profiles\\me'], fs, HOME)).toThrow(
      'AGENT_BUS_WORKER_REPOS: D:\\profiles\\me is too wide',
    );
    expect(() =>
      resolveWorkerRepos(
        ['D:\\profiles'],
        fakeFs(['D:\\profiles', 'D:\\profiles\\me'], [], { 'c:\\users\\me': 'D:\\profiles\\me' }),
        HOME,
      ),
    ).toThrow('is too wide');
  });

  it('refuses a folder whose name has no project slug', () => {
    const fs = fakeFs(['C:\\repos\\___']);
    expect(() => resolveWorkerRepos(['C:\\repos\\___'], fs, HOME)).toThrow(
      'AGENT_BUS_WORKER_REPOS: C:\\repos\\___ has no project name',
    );
  });

  it('refuses two entries with one slug', () => {
    const fs = fakeFs(['C:\\a\\Agent-Bus', 'D:\\b\\agent-bus']);
    expect(() => resolveWorkerRepos(['C:\\a\\Agent-Bus', 'D:\\b\\agent-bus'], fs, HOME)).toThrow(
      'AGENT_BUS_WORKER_REPOS: D:\\b\\agent-bus repeats project agent-bus',
    );
  });

  it('refuses one repo listed twice, in another case', () => {
    const fs = fakeFs(['C:\\Repos\\Agent-Bus']);
    expect(() =>
      resolveWorkerRepos(['C:\\Repos\\Agent-Bus', 'c:\\repos\\agent-bus\\'], fs, HOME),
    ).toThrow('repeats project agent-bus');
  });

  it('returns nothing for no entries', () => {
    expect(resolveWorkerRepos([], fakeFs([]), HOME)).toEqual([]);
  });
});

describe('WorkerRepos', () => {
  const repos = new WorkerRepos([
    { root: 'C:\\repos\\agent-bus', project: 'agent-bus' },
    { root: 'C:\\repos\\code-notes', project: 'code-notes' },
  ]);

  it('forProject matches only the exact slug', () => {
    expect(repos.forProject('agent-bus')).toEqual({
      root: 'C:\\repos\\agent-bus',
      project: 'agent-bus',
    });
    expect(repos.forProject('code-notes')?.root).toBe('C:\\repos\\code-notes');
    expect(repos.forProject('Agent-Bus')).toBeUndefined();
    expect(repos.forProject('agent')).toBeUndefined();
    expect(repos.forProject('agent-bus-2')).toBeUndefined();
    expect(repos.forProject('')).toBeUndefined();
  });

  it('maps nothing when empty', () => {
    expect(new WorkerRepos([]).forProject('agent-bus')).toBeUndefined();
  });
});

describe('startBroker with worker repos', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-worker-repos-'));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const config = (workerRepos: string[]) => ({
    port: 0,
    dataDir: dir,
    tokens: TOKENS,
    slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
    workerRepos,
  });
  const deps = () => ({
    log: silentLogger,
    slackApi: new FakeSlack(),
    connection: null,
    queueOptions: { minIntervalMs: 0 },
    digest: null,
    dbFile: ':memory:',
  });

  it('refuses to start on a bad entry, naming it', async () => {
    const file = path.join(dir, 'not-a-repo.txt');
    await writeFile(file, 'x');
    await expect(startBroker(config([file]), deps())).rejects.toThrow(
      `AGENT_BUS_WORKER_REPOS: ${file} is not a folder`,
    );
  });

  it('offers spawn on a task submitted while Slack connects', async () => {
    const repo = path.join(dir, 'Startup');
    await mkdir(repo);
    const slack = new FakeSlack();
    const realStart = http.startHttpServer;
    let options: http.HttpOptions | undefined;
    const start = vi.spyOn(http, 'startHttpServer').mockImplementation((input) => {
      options = input;
      return realStart(input);
    });
    const connection = {
      state: 'connected' as const,
      app: { action: () => undefined, event: () => undefined } as unknown as App,
      start: () => {
        if (!options?.tasks) throw new Error('HTTP services missing');
        const creator = options.service.register({
          platform: 'codex',
          project: 'startup',
          purpose: 'Read',
        });
        options.tasks.createTask({
          platform: 'codex',
          session: creator.session.id,
          key: creator.key,
          title: 'Read',
          brief: 'Read this repo',
          to: { platform: 'claude', project: 'startup' },
        });
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
    };
    try {
      const broker = await startBroker(config([repo]), { ...deps(), slackApi: slack, connection });
      try {
        await vi.waitFor(() =>
          expect(
            slack.posts.some((post) =>
              JSON.stringify(post.blocks ?? []).includes('agentbus_task_spawn_ro'),
            ),
          ).toBe(true),
        );
      } finally {
        await broker.stop();
      }
    } finally {
      start.mockRestore();
    }
  });

  it('starts with the resolved repos', async () => {
    const repo = path.join(dir, 'Example');
    await mkdir(repo);
    const broker = await startBroker(config([repo]), deps());
    try {
      expect(broker.workerRepos.forProject('example')?.root).toBe(await realpath(repo));
    } finally {
      await broker.stop();
    }
  });
});
