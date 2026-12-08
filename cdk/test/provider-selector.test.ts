import { DescribeTasksCommand, ECSClient, ListTasksCommand } from '@aws-sdk/client-ecs';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { generateKeyPairSync } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { globProblem } from '../lambda/provider-selector/glob';
import {
  AllowList,
  SelectorConfig,
  SelectorInput,
  allowed,
  githubRefType,
  globMatches,
  loadConfig,
  parseAllowList,
  parseGithubApps,
  cachedTokens,
  parseOrgCaps,
  readAllowList,
  refTypeNeeded,
  resetGithubCaches,
  route,
  runningTasks,
  runningTasksOf,
  select,
} from '../lambda/provider-selector/handler';

const providers = {
  'grun-x/acme/fg-large': ['fg-large', 'linux', 'arm64'],
  'grun-x/acme/fg-medium': ['fg-medium', 'linux', 'arm64'],
  'grun-x/acme/fg-small': ['fg-small', 'linux', 'arm64'],
};
const shapeLabels = ['fg-small', 'fg-medium', 'fg-large'];
const job = (labels: string[], extra: Partial<SelectorInput> = {}): SelectorInput => ({
  payload: { workflow_job: { labels }, repository: { full_name: 'acme/repo' } },
  providers,
  ...extra,
});
const config: SelectorConfig = { clusterArn: 'cluster', maxConcurrentTasks: 3, onExceed: 'skip', shapeLabels, stackName: 'grun-x' };

const ecs = mockClient(ECSClient);
const tasks = (n: number, token?: string) => ({ taskArns: Array.from({ length: n }, (_, i) => `t${i}`), nextToken: token });

let logged: string[];
beforeEach(() => {
  ecs.reset();
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => void logged.push(a.join(' ')));
});
afterEach(() => vi.restoreAllMocks());

describe('route', () => {
  it('sends a job to the provider of its shape label', () => {
    expect(route(job(['self-hosted', 'linux', 'arm64', 'fg-medium']), shapeLabels)).toEqual({
      provider: 'grun-x/acme/fg-medium',
      labels: providers['grun-x/acme/fg-medium'],
    });
  });

  it('is case blind', () => {
    expect(route(job(['FG-Small']), shapeLabels).provider).toBe('grun-x/acme/fg-small');
  });

  it('gives a job that names two shapes the larger one', () => {
    expect(route(job(['fg-small', 'fg-large']), shapeLabels).provider).toBe('grun-x/acme/fg-large');
  });

  it('keeps the default choice when the job names no shape', () => {
    const r = route(job(['linux'], { defaultProvider: 'grun-x/acme/fg-medium', defaultLabels: ['fg-medium'] }), shapeLabels);
    expect(r).toEqual({ provider: 'grun-x/acme/fg-medium', labels: ['fg-medium'] });
  });

  it('starts nothing for a job that fits no provider', () => {
    expect(route(job(['gpu']), shapeLabels)).toEqual({});
  });
});

describe('runningTasks', () => {
  it('counts across pages and stops once past the limit', async () => {
    ecs.on(ListTasksCommand).resolvesOnce(tasks(2, 'next')).resolvesOnce(tasks(2, 'more')).resolvesOnce(tasks(2));
    expect(await runningTasks(new ECSClient({}), 'c', 3)).toBe(4);
    expect(ecs.commandCalls(ListTasksCommand)).toHaveLength(2);
    expect(ecs.commandCalls(ListTasksCommand)[0].args[0].input).toMatchObject({ cluster: 'c', desiredStatus: 'RUNNING' });
  });
});

describe('select', () => {
  it('starts the job below the cap', async () => {
    ecs.on(ListTasksCommand).resolves(tasks(2));
    expect((await select(job(['fg-large']), config)).provider).toBe('grun-x/acme/fg-large');
  });

  it('refuses at the cap, records the metric and starts nothing', async () => {
    ecs.on(ListTasksCommand).resolves(tasks(3));
    expect(await select(job(['fg-large']), config)).toEqual({});
    const line = JSON.parse(logged.find((l) => l.includes('CapRefused'))!);
    expect(line._aws.CloudWatchMetrics[0]).toMatchObject({ Namespace: 'Grun', Metrics: [{ Name: 'CapRefused' }] });
    expect(line).toMatchObject({ Stack: 'grun-x', CapRefused: 1, running: 3, max: 3, action: 'skip', repository: 'acme/repo' });
  });

  it('fails the delivery in defer mode, so that GitHub redelivers it', async () => {
    ecs.on(ListTasksCommand).resolves(tasks(5));
    await expect(select(job(['fg-large']), { ...config, onExceed: 'defer' })).rejects.toThrow('task cap reached');
    expect(logged.some((l) => l.includes('CapRefused'))).toBe(true);
  });

  it('does not ask ECS about a job it would not start anyway', async () => {
    expect(await select(job(['gpu']), config)).toEqual({});
    expect(ecs.commandCalls(ListTasksCommand)).toHaveLength(0);
  });
});

describe('globMatches: character classes and the digit-anchored release pattern', () => {
  it('v[0-9]* admits version tags and not vanilla, verify-x, ver-335 or a path', () => {
    for (const t of ['v1', 'v1.2.3', 'v0.10.0-rc.1', 'v2026.12.8']) expect(globMatches('v[0-9]*', t)).toBe(true);
    for (const t of ['vanilla', 'verify-x', 'ver-335', 'v', 'v-1', 'v1/x', 'xv1', 'V1']) expect(globMatches('v[0-9]*', t)).toBe(false);
    expect(globMatches('sdk-*/v[0-9]*', 'sdk-java/v1.0.0')).toBe(true);
    expect(globMatches('sdk-*/v[0-9]*', 'sdk-java/vanilla')).toBe(false);
    expect(globMatches('v[0-9]*-rc.*', 'v1.2.3-rc.1')).toBe(true);
  });

  it('reads ranges and sets, and nothing in a class is special', () => {
    expect(globMatches('[a-f0-9][._]x', 'c.x')).toBe(true);
    expect(globMatches('[a-f0-9][._]x', 'g.x')).toBe(false);
    expect(globMatches('[.]', 'a')).toBe(false);
  });

  it('refuses a malformed class instead of guessing', () => {
    for (const bad of ['v[0-9', 'v[]', 'v[^0-9]*', 'v[!a]', 'v[9-0]*', 'v[a/b]', 'v[0-9-]', 'v[-]', 'v[*]', 'v[.-9]*', 'v[.-_]*', 'v[+-9]', 'v[0-z]', 'v[a-Z]']) {
      expect(globProblem(bad), bad).toBeDefined();
      expect(() => globMatches(bad, 'v1')).toThrow();
    }
    expect(globProblem('v[0-9]*')).toBeUndefined();
    for (const ok of ['[a-f0-9][._]x', '[A-Z]', '[a-zA-Z0-9._]']) expect(globProblem(ok), ok).toBeUndefined();
    expect(() => parseAllowList(JSON.stringify({ acme: [{ repository: 'acme/x', refs: ['v[0-9'] }] }))).toThrow(/ALLOW_LIST acme\[0\]/);
    expect(() => parseAllowList(JSON.stringify({ acme: [{ repository: 'acme/x', refsExclude: ['v[]'] }] }))).toThrow(/ALLOW_LIST/);
  });
});

describe('globMatches', () => {
  it('lets * match any characters but /, ** any characters, and nothing else is special', () => {
    expect(globMatches('v*', 'v1.2.3')).toBe(true);
    expect(globMatches('v*', 'x1')).toBe(false);
    expect(globMatches('v*', 'v1/x')).toBe(false); // * does not cross /
    expect(globMatches('v*', 'xv1')).toBe(false); // anchored at the start
    expect(globMatches('release/*', 'release/2026')).toBe(true);
    expect(globMatches('release/*', 'release/2026/10')).toBe(false);
    expect(globMatches('release/**', 'release/2026/10')).toBe(true);
    expect(globMatches('**', 'a/b/c')).toBe(true);
    expect(globMatches('*', 'a/b')).toBe(false);
    expect(globMatches('*', '')).toBe(true);
    expect(globMatches('*/v*', 'acme/v1.0.0')).toBe(true);
    expect(globMatches('sdk-*/v*', 'sdk-java/v1.0.0')).toBe(true);
    expect(globMatches('sdk-*/v*', 'sdk-java/x/v1.0.0')).toBe(false);
    expect(globMatches('v1.2', 'v1x2')).toBe(false); // the dot is a dot
    expect(globMatches('a+b', 'aab')).toBe(false);
    expect(globMatches('[ab]', 'a')).toBe(true); // a class
    expect(globMatches('[ab]', '[ab]')).toBe(false);
    expect(globMatches('main', 'main2')).toBe(false);
    expect(globMatches('main', 'Main')).toBe(false); // case-sensitive
  });
});

describe('the allow-list', () => {
  const allow: AllowList = {
    acme: [
      { repository: 'acme/app' },
      { repository: 'acme/release', workflows: ['release', 'publish'], refs: ['v*', 'sdk-*/v*'] },
    ],
    open: null,
  };
  const withAllow: SelectorConfig = { ...config, allow };
  const ev = (org: string | undefined, repo: string, workflow: string | undefined, ref: string | null | undefined, labels = ['fg-large']): SelectorInput => ({
    payload: {
      organization: org ? { login: org } : undefined,
      repository: { full_name: repo },
      workflow_job: { labels, workflow_name: workflow, head_branch: ref },
    },
    providers,
  });
  const ok = (e: SelectorInput) => allowed(e.payload, allow);

  it('admits a repository that is listed without narrowing, whatever its workflow and ref', () => {
    expect(ok(ev('acme', 'acme/app', 'anything', 'any/branch'))).toBe(true);
    expect(ok(ev('acme', 'acme/app', undefined, null))).toBe(true);
  });

  it('refuses a repository that is not listed, and compares the repository case-insensitively', () => {
    expect(ok(ev('acme', 'acme/other', 'release', 'v1'))).toBe(false);
    expect(ok(ev('acme', 'acme/app-fork', 'release', 'v1'))).toBe(false);
    expect(ok(ev('acme', 'ACME/App', 'x', 'main'))).toBe(true);
    expect(ok(ev('Acme', 'acme/app', 'x', 'main'))).toBe(true); // the login is case-insensitive too
  });

  it('checks the workflow name exactly when the entry names workflows', () => {
    expect(ok(ev('acme', 'acme/release', 'release', 'v1'))).toBe(true);
    expect(ok(ev('acme', 'acme/release', 'publish', 'v1'))).toBe(true);
    expect(ok(ev('acme', 'acme/release', 'Release', 'v1'))).toBe(false);
    expect(ok(ev('acme', 'acme/release', 'release ', 'v1'))).toBe(false);
    expect(ok(ev('acme', 'acme/release', 'ci', 'v1'))).toBe(false);
    expect(ok(ev('acme', 'acme/release', undefined, 'v1'))).toBe(false); // no name in the payload: refused
  });

  it('checks the ref against the globs when the entry names refs', () => {
    expect(ok(ev('acme', 'acme/release', 'release', 'v1.2.3'))).toBe(true);
    expect(ok(ev('acme', 'acme/release', 'release', 'sdk-go/v1.2.3'))).toBe(true);
    expect(ok(ev('acme', 'acme/release', 'release', 'main'))).toBe(false);
    expect(ok(ev('acme', 'acme/release', 'release', 'xv1'))).toBe(false);
    expect(ok(ev('acme', 'acme/release', 'release', null))).toBe(false);
  });

  it('refuses a ref that matches refsExclude, and leaves an entry without it as it was', () => {
    const tags: AllowList = {
      acme: [
        { repository: 'acme/wallet', workflows: ['Release'], refs: ['v*', 'main'], refsExclude: ['v*-*'] },
        { repository: 'acme/wallet', workflows: ['Release'], refs: ['v*-rc.*'] },
      ],
    };
    const tagOk = (ref: string | null) => allowed(ev('acme', 'acme/wallet', 'Release', ref).payload, tags);
    expect(tagOk('v1.0.14')).toBe(true); // stable
    expect(tagOk('main')).toBe(true);
    expect(tagOk('v1.0.14-rc.2')).toBe(true); // refused by the first entry, admitted by the second
    expect(tagOk('v1.0.14-login.1')).toBe(false); // a test tag: excluded, and no entry admits it
    expect(tagOk('feature/x')).toBe(false);
    expect(tagOk(null)).toBe(false);
    const only: AllowList = { acme: [{ repository: 'acme/wallet', refs: ['v*'], refsExclude: ['v*-*'] }] };
    expect(allowed(ev('acme', 'acme/wallet', 'x', 'v1.0.14-rc.2').payload, only)).toBe(false);
    // without refsExclude nothing changes
    expect(ok(ev('acme', 'acme/release', 'release', 'v1.2.3-rc.1'))).toBe(true);
  });

  it('applies refsExclude to an entry without refs (any ref but the excluded ones)', () => {
    const noRefs: AllowList = { acme: [{ repository: 'acme/app', refsExclude: ['dependabot/**'] }] };
    expect(allowed(ev('acme', 'acme/app', 'ci', 'main').payload, noRefs)).toBe(true);
    expect(allowed(ev('acme', 'acme/app', 'ci', 'dependabot/npm/x').payload, noRefs)).toBe(false);
    // a single * stops at the slash, so it excludes one segment only
    const one: AllowList = { acme: [{ repository: 'acme/app', refsExclude: ['dependabot/*'] }] };
    expect(allowed(ev('acme', 'acme/app', 'ci', 'dependabot/x').payload, one)).toBe(false);
    expect(allowed(ev('acme', 'acme/app', 'ci', 'dependabot/npm/x').payload, one)).toBe(true);
  });

  it('leaves an organisation marked unrestricted alone', () => {
    expect(ok(ev('open', 'open/anything', 'x', 'y'))).toBe(true);
  });

  it('refuses an organisation the file does not know, or a payload without one, once any list exists', () => {
    expect(ok(ev('stranger', 'stranger/app', 'x', 'main'))).toBe(false);
    expect(ok(ev(undefined, 'acme/app', 'x', 'main'))).toBe(false);
  });

  it('considers every job when there is no list', () => {
    expect(allowed(ev('stranger', 'stranger/app', 'x', 'main').payload, undefined)).toBe(true);
    expect(allowed(ev('stranger', 'stranger/app', 'x', 'main').payload, {})).toBe(true);
  });

  it('starts an allowed job as before', async () => {
    ecs.on(ListTasksCommand).resolves(tasks(0));
    expect((await select(ev('acme', 'acme/app', 'ci', 'main'), withAllow)).provider).toBe('grun-x/acme/fg-large');
    expect(logged.some((l) => l.includes('AllowRefused'))).toBe(false);
  });

  it('does not change routing: an allowed job that fits no provider still starts nothing', async () => {
    expect(await select(ev('acme', 'acme/app', 'ci', 'main', ['gpu']), withAllow)).toEqual({});
    expect(logged.some((l) => l.includes('AllowRefused'))).toBe(false);
  });

  it('refuses a job that is not allowed with one AllowRefused metric, and never asks ECS about it', async () => {
    expect(await select(ev('acme', 'acme/evil', 'release', 'v1'), withAllow)).toEqual({});
    expect(ecs.commandCalls(ListTasksCommand)).toHaveLength(0);
    const lines = logged.filter((l) => l.includes('AllowRefused'));
    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0]);
    expect(line._aws.CloudWatchMetrics[0]).toEqual({ Namespace: 'Grun', Dimensions: [['Stack']], Metrics: [{ Name: 'AllowRefused', Unit: 'Count' }] });
    expect(line).toMatchObject({ Stack: 'grun-x', AllowRefused: 1, repository: 'acme/evil', workflow: 'release', ref: 'v1' });
    expect(logged.some((l) => l.includes('CapRefused'))).toBe(false);
  });

  it('refuses before the cap, even where the cluster is full or the cap defers', async () => {
    ecs.on(ListTasksCommand).resolves(tasks(9));
    await expect(select(ev('acme', 'acme/release', 'release', 'main'), { ...withAllow, onExceed: 'defer' })).resolves.toEqual({});
    expect(ecs.commandCalls(ListTasksCommand)).toHaveLength(0);
  });

  it('refuses the job of an unknown organisation (fail closed) and records it', async () => {
    expect(await select(ev('stranger', 'stranger/app', 'ci', 'main'), withAllow)).toEqual({});
    expect(JSON.parse(logged.find((l) => l.includes('AllowRefused'))!)).toMatchObject({ organization: 'stranger', repository: 'stranger/app' });
  });
});

describe('the org-wide row (owner/*)', () => {
  // AW-148: a new repository of the organisation needs no change to the list.
  const wide: AllowList = { acme: [{ repository: 'acme/*', workflows: ['Release'], refs: ['v*'] }] };
  const ev = (org: string | undefined, repo: string | undefined, workflow: string | undefined, ref: string | null | undefined) => ({
    organization: org ? { login: org } : undefined,
    repository: repo ? { full_name: repo } : undefined,
    workflow_job: { labels: ['fg-large'], workflow_name: workflow, head_branch: ref },
  });
  const ok = (org: string | undefined, repo: string | undefined, workflow: string | undefined, ref: string | null | undefined) =>
    allowed(ev(org, repo, workflow, ref), wide);

  it('admits the named workflow on a tag of any repository of the organisation, one never listed too', () => {
    expect(ok('acme', 'acme/landing-ie', 'Release', 'v1.0.0')).toBe(true);
    expect(ok('acme', 'acme/landing-dom', 'Release', 'v0.1.0')).toBe(true);
    expect(ok('acme', 'acme/a-repository-made-tomorrow', 'Release', 'v2.3.4')).toBe(true);
    expect(ok('acme', 'ACME/Mixed-Case', 'Release', 'v1')).toBe(true);
  });

  it('keeps the narrowing: another workflow, a branch or a missing name stays refused', () => {
    expect(ok('acme', 'acme/app', 'CI', 'v1.0.0')).toBe(false);
    expect(ok('acme', 'acme/app', 'Release', 'main')).toBe(false);
    expect(ok('acme', 'acme/app', 'Release', null)).toBe(false);
    expect(ok('acme', 'acme/app', undefined, 'v1')).toBe(false);
  });

  it('is the organisation\'s only: not a repository of another owner, not a prefix, not a nested name', () => {
    expect(ok('acme', 'acme-evil/app', 'Release', 'v1')).toBe(false);
    expect(ok('acme', 'other/app', 'Release', 'v1')).toBe(false);
    expect(ok('acme', 'acme/', 'Release', 'v1')).toBe(false);
    expect(ok('acme', 'acme/a/b', 'Release', 'v1')).toBe(false);
    expect(ok('acme', undefined, 'Release', 'v1')).toBe(false);
    expect(ok('other', 'other/app', 'Release', 'v1')).toBe(false); // an organisation with no row at all
  });

  it('honours refsExclude, and mixes with rows that name a repository', () => {
    const mixed: AllowList = {
      acme: [
        { repository: 'acme/*', workflows: ['Release'], refs: ['v*'], refsExclude: ['v*-*'] },
        { repository: 'acme/wallet', workflows: ['Deploy'], refs: ['main'] },
      ],
    };
    const a = (repo: string, wf: string, ref: string) => allowed(ev('acme', repo, wf, ref), mixed);
    expect(a('acme/new', 'Release', 'v1.0.0')).toBe(true);
    expect(a('acme/new', 'Release', 'v1.0.0-rc.1')).toBe(false);
    expect(a('acme/wallet', 'Deploy', 'main')).toBe(true);
    expect(a('acme/new', 'Deploy', 'main')).toBe(false);
  });

  it('is read by parseAllowList, and only when it narrows', () => {
    expect(parseAllowList('{"acme":[{"repository":"acme/*","workflows":["Release"],"refs":["v*"]}]}')).toEqual(wide);
    expect(parseAllowList('{"acme":[{"repository":"acme/*","refs":["v*"]}]}').acme).toHaveLength(1);
    expect(() => parseAllowList('{"acme":[{"repository":"acme/*"}]}')).toThrow(/needs workflows or refs/);
    expect(() => parseAllowList('{"acme":[{"repository":"acme/*","refsExclude":["v*-*"]}]}')).toThrow(/needs workflows or refs/);
    expect(() => parseAllowList('{"acme":[{"repository":"acme/app*","refs":["v*"]}]}')).toThrow(/owner\/name or owner\/\*/);
    expect(() => parseAllowList('{"acme":[{"repository":"*/app","refs":["v*"]}]}')).toThrow(/owner\/name or owner\/\*/);
  });
});

describe('the cap of one organisation', () => {
  const taggedTask = (arn: string, org: string) => ({ taskArn: arn, tags: [{ key: 'company', value: org }] });
  const ev = (org: string): SelectorInput => ({
    payload: { organization: { login: org }, repository: { full_name: `${org}/app` }, workflow_job: { labels: ['fg-large'] } },
    providers,
  });
  const capped: SelectorConfig = { ...config, maxConcurrentTasks: 10, orgCaps: { acme: 2 }, orgTagKey: 'company' };

  it('counts the tasks of the organisation by tag, across pages and batches of 100', async () => {
    const arns = Array.from({ length: 150 }, (_, i) => `t${i}`);
    ecs.on(ListTasksCommand).resolvesOnce({ taskArns: arns, nextToken: 'n' }).resolvesOnce({ taskArns: ['t150'] });
    ecs.on(DescribeTasksCommand).callsFake((i) => ({
      tasks: (i.tasks as string[]).map((a) => taggedTask(a, Number(a.slice(1)) % 3 === 0 ? 'Acme' : 'other')),
    }));
    expect(await runningTasksOf(new ECSClient({}), 'c', 'company', 'acme', 1000)).toBe(51); // 0, 3, ... 150, case-insensitive
    expect(ecs.commandCalls(DescribeTasksCommand).map((c) => c.args[0].input.tasks!.length)).toEqual([100, 50, 1]);
    expect(ecs.commandCalls(DescribeTasksCommand)[0].args[0].input.include).toEqual(['TAGS']);
  });

  it('stops reading once past the limit', async () => {
    ecs.on(ListTasksCommand).resolvesOnce({ taskArns: ['t0', 't1'], nextToken: 'n' }).resolvesOnce({ taskArns: ['t2'] });
    ecs.on(DescribeTasksCommand).callsFake((i) => ({ tasks: (i.tasks as string[]).map((a) => taggedTask(a, 'acme')) }));
    expect(await runningTasksOf(new ECSClient({}), 'c', 'company', 'acme', 2)).toBe(2);
    expect(ecs.commandCalls(ListTasksCommand)).toHaveLength(1);
  });

  it('is zero for no task, and ignores a task without the tag', async () => {
    ecs.on(ListTasksCommand).resolves({ taskArns: [] });
    expect(await runningTasksOf(new ECSClient({}), 'c', 'company', 'acme', 5)).toBe(0);
    ecs.reset();
    ecs.on(ListTasksCommand).resolves({ taskArns: ['t0', 't1'] });
    ecs.on(DescribeTasksCommand).resolves({ tasks: [{ taskArn: 't0' }, { taskArn: 't1', tags: [{ key: 'other', value: 'acme' }] }] });
    expect(await runningTasksOf(new ECSClient({}), 'c', 'company', 'acme', 5)).toBe(0);
  });

  const cluster = (acme: number, other: number) => {
    // ListTasks is called for the shared count (ARNs only) and for the organisation's count.
    ecs.on(ListTasksCommand).resolves({ taskArns: [...Array.from({ length: acme }, (_, i) => `a${i}`), ...Array.from({ length: other }, (_, i) => `o${i}`)] });
    ecs.on(DescribeTasksCommand).callsFake((i) => ({
      tasks: (i.tasks as string[]).map((a) => taggedTask(a, a.startsWith('a') ? 'acme' : 'other')),
    }));
  };

  it('refuses a job of the organisation at its cap although the shared one has room, with one OrgCapRefused metric', async () => {
    cluster(2, 1);
    expect(await select(ev('acme'), capped)).toEqual({});
    const lines = logged.filter((l) => l.includes('OrgCapRefused'));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ Stack: 'grun-x', OrgCapRefused: 1, organization: 'acme', running: 2, max: 2, action: 'skip' });
    expect(logged.some((l) => l.includes('"CapRefused"'))).toBe(false);
  });

  it('starts the job below the cap', async () => {
    cluster(1, 5);
    expect((await select(ev('acme'), capped)).provider).toBe('grun-x/acme/fg-large');
  });

  it('leaves another organisation alone: no cap of its own, no DescribeTasks', async () => {
    ecs.on(ListTasksCommand).resolves(tasks(3));
    expect((await select(ev('other'), capped)).provider).toBe('grun-x/acme/fg-large'); // the fixture has one provider table
    expect(ecs.commandCalls(DescribeTasksCommand)).toHaveLength(0);
  });

  it('defers like the shared cap when onExceed is defer', async () => {
    cluster(2, 0);
    await expect(select(ev('acme'), { ...capped, onExceed: 'defer' })).rejects.toThrow(/task cap of acme reached \(2\/2\)/);
  });

  it('is inside the shared cap: the shared cap still refuses first', async () => {
    ecs.on(ListTasksCommand).resolves(tasks(10));
    expect(await select(ev('acme'), capped)).toEqual({});
    expect(logged.some((l) => l.includes('"CapRefused"'))).toBe(true);
    expect(ecs.commandCalls(DescribeTasksCommand)).toHaveLength(0);
  });

  it('is read from ORG_CAPS and ORG_TAG_KEY, strictly', () => {
    const base = { CLUSTER_ARN: 'c', MAX_CONCURRENT_TASKS: '10', ON_EXCEED: 'skip', SHAPE_LABELS: 'a', STACK_NAME: 's' };
    expect(loadConfig({ ...base, ORG_CAPS: '{"Acme":2}', ORG_TAG_KEY: 'company' })).toMatchObject({ orgCaps: { acme: 2 }, orgTagKey: 'company' });
    expect(loadConfig(base)).not.toHaveProperty('orgCaps');
    expect(() => loadConfig({ ...base, ORG_CAPS: '{"acme":2}' })).toThrow('ORG_TAG_KEY');
    expect(parseOrgCaps('{}')).toEqual({});
    for (const bad of ['{', '[]', '{"acme":0}', '{"acme":1.5}', '{"acme":"2"}', '{"acme":1,"ACME":2}']) {
      expect(() => parseOrgCaps(bad), bad).toThrow(/ORG_CAPS/);
    }
  });
});

describe('parseAllowList', () => {
  it('reads refsExclude', () => {
    expect(parseAllowList('{"acme":[{"repository":"acme/app","refs":["v*"],"refsExclude":["v*-*"]}]}')).toEqual({
      acme: [{ repository: 'acme/app', refs: ['v*'], refsExclude: ['v*-*'] }],
    });
  });

  it('reads a map keyed by organisation, lowercasing the key', () => {
    expect(parseAllowList('{"Acme":[{"repository":"acme/app","refs":["v*"]}],"open":null}')).toEqual({
      acme: [{ repository: 'acme/app', refs: ['v*'] }],
      open: null,
    });
  });

  it.each([
    ['not json', '{'],
    ['an array', '[]'],
    ['a string', '"x"'],
    ['an empty list', '{"acme":[]}'],
    ['a non-list', '{"acme":{"repository":"acme/app"}}'],
    ['an entry without a repository', '{"acme":[{"refs":["v*"]}]}'],
    ['a repository without an owner', '{"acme":[{"repository":"app"}]}'],
    ['an unknown key', '{"acme":[{"repository":"acme/app","branch":"main"}]}'],
    ['empty workflows', '{"acme":[{"repository":"acme/app","workflows":[]}]}'],
    ['a non-string ref', '{"acme":[{"repository":"acme/app","refs":[1]}]}'],
    ['empty refsExclude', '{"acme":[{"repository":"acme/app","refsExclude":[]}]}'],
    ['a non-string refsExclude', '{"acme":[{"repository":"acme/app","refsExclude":[1]}]}'],
    ['the same organisation twice', '{"acme":null,"ACME":null}'],
  ])('throws on %s', (_n, text) => {
    expect(() => parseAllowList(text)).toThrow(/ALLOW_LIST/);
  });
});

describe('readAllowList', () => {
  const built = '{"acme":[{"repository":"acme/app","refs":["v[0-9]*"],"refTypes":["tag"]}],"widgets":null}';
  const plain = '{"other":[{"repository":"other/app"}]}';

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads the list built into the bundle, ignoring the environment', () => {
    vi.stubGlobal('GRUN_ALLOW_LIST', built);
    const want = { acme: [{ repository: 'acme/app', refs: ['v[0-9]*'], refTypes: ['tag'] }], widgets: null };
    expect(readAllowList({})).toEqual(want);
    expect(readAllowList({ ALLOW_LIST: plain })).toEqual(want);
  });

  it('falls back to the plain ALLOW_LIST variable when nothing is built in (a stack deployed before the move)', () => {
    expect(readAllowList({ ALLOW_LIST: plain })).toEqual({ other: [{ repository: 'other/app' }] });
  });

  it('throws when the stack expects a list and none is built in or set, so nothing is admitted', () => {
    expect(() => readAllowList({ ALLOW_LIST_EXPECTED: '1' })).toThrow(/ALLOW_LIST_EXPECTED/);
    vi.stubGlobal('GRUN_ALLOW_LIST', '');
    expect(() => readAllowList({ ALLOW_LIST_EXPECTED: '1' })).toThrow(/refusing to run/);
    const base = { CLUSTER_ARN: 'c', MAX_CONCURRENT_TASKS: '1', ON_EXCEED: 'skip', SHAPE_LABELS: 'a', STACK_NAME: 's' };
    expect(() => loadConfig({ ...base, ALLOW_LIST_EXPECTED: '1' })).toThrow(/ALLOW_LIST_EXPECTED/);
  });

  it('runs when the stack expects a list and one is built in or set', () => {
    vi.stubGlobal('GRUN_ALLOW_LIST', built);
    expect(readAllowList({ ALLOW_LIST_EXPECTED: '1' })).toHaveProperty('widgets', null);
    vi.unstubAllGlobals();
    expect(readAllowList({ ALLOW_LIST_EXPECTED: '1', ALLOW_LIST: plain })).toEqual({ other: [{ repository: 'other/app' }] });
  });

  it('has no list when neither is set and nothing is expected', () => {
    expect(readAllowList({})).toBeUndefined();
    vi.stubGlobal('GRUN_ALLOW_LIST', '');
    expect(readAllowList({})).toBeUndefined();
  });

  it('parses once for the same text and again when the text changes', () => {
    vi.stubGlobal('GRUN_ALLOW_LIST', built);
    const first = readAllowList({});
    expect(readAllowList({})).toBe(first);
    vi.stubGlobal('GRUN_ALLOW_LIST', '{"acme":null}');
    expect(readAllowList({})).toEqual({ acme: null });
  });

  it('throws a clear error on a malformed built-in list or variable', () => {
    vi.stubGlobal('GRUN_ALLOW_LIST', '{"acme":');
    expect(() => readAllowList({})).toThrow(/ALLOW_LIST is not valid JSON/);
    vi.unstubAllGlobals();
    expect(() => readAllowList({ ALLOW_LIST: '[]' })).toThrow(/ALLOW_LIST must be a JSON object/);
  });

  it('is what loadConfig uses', () => {
    vi.stubGlobal('GRUN_ALLOW_LIST', built);
    const base = { CLUSTER_ARN: 'c', MAX_CONCURRENT_TASKS: '1', ON_EXCEED: 'skip', SHAPE_LABELS: 'a', STACK_NAME: 's' };
    expect(loadConfig(base).allow).toHaveProperty('widgets', null);
  });
});

describe('loadConfig', () => {
  it('reads ALLOW_LIST and throws on a malformed one', () => {
    const base = { CLUSTER_ARN: 'c', MAX_CONCURRENT_TASKS: '1', ON_EXCEED: 'skip', SHAPE_LABELS: 'a', STACK_NAME: 's' };
    expect(loadConfig({ ...base, ALLOW_LIST: '{"acme":[{"repository":"acme/app"}]}' }).allow).toEqual({ acme: [{ repository: 'acme/app' }] });
    expect(loadConfig(base)).not.toHaveProperty('allow');
    expect(() => loadConfig({ ...base, ALLOW_LIST: '{"acme":' })).toThrow('ALLOW_LIST');
  });

  it('reads the environment', () => {
    expect(
      loadConfig({ CLUSTER_ARN: 'c', MAX_CONCURRENT_TASKS: '20', ON_EXCEED: 'defer', SHAPE_LABELS: 'a,b', STACK_NAME: 's' }),
    ).toEqual({ clusterArn: 'c', maxConcurrentTasks: 20, onExceed: 'defer', shapeLabels: ['a', 'b'], stackName: 's' });
  });

  it('names a missing variable', () => {
    expect(() => loadConfig({})).toThrow('CLUSTER_ARN');
  });
});

describe('refTypes: a tag row refuses a branch named like a tag', () => {
  // The workflow_job webhook has the tag NAME in head_branch for a tag push, so a branch called v1.2.3 looks the same.
  const SHA = 'a'.repeat(40);
  const OTHER = 'b'.repeat(40);
  const TOKEN = 'ghs_TOKEN_MUST_NOT_BE_LOGGED';
  const allow: AllowList = {
    acme: [
      { repository: 'acme/release', workflows: ['release'], refs: ['v[0-9]*'], refTypes: ['tag'] },
      { repository: 'acme/app', workflows: ['release'], refs: ['v[0-9]*'] },
      { repository: 'acme/both', refs: ['v[0-9]*'], refTypes: ['tag', 'branch'] },
      { repository: 'acme/deploy', workflows: ['deploy'], refs: ['master'], refTypes: ['branch'] },
    ],
  };
  const githubApps = { acme: { githubSecretArn: 'arn:gh', privateKeySecretArn: 'arn:pk' } };
  const cfg: SelectorConfig = { ...config, allow, githubApps };
  const ev = (repo: string, ref: string, extra: Record<string, unknown> = {}): SelectorInput => ({
    payload: {
      organization: { login: 'acme' },
      repository: { full_name: repo },
      installation: { id: 42 },
      workflow_job: { labels: ['fg-large'], workflow_name: 'release', head_branch: ref, head_sha: SHA, ...extra },
    },
    providers,
  });

  const sm = mockClient(SecretsManagerClient);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  let errors: string[];
  beforeEach(() => {
    resetGithubCaches();
    sm.reset();
    sm.on(GetSecretValueCommand, { SecretId: 'arn:gh' }).resolves({ SecretString: JSON.stringify({ appId: 7 }) });
    sm.on(GetSecretValueCommand, { SecretId: 'arn:pk' }).resolves({ SecretString: PEM });
    ecs.on(ListTasksCommand).resolves(tasks(0));
    errors = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => void errors.push(a.join(' ')));
  });

  /**
   * GitHub as a map of tags (name -> commit) per repository, 100 a page with a Link header; the token request
   * is answered. `failPage` makes that page of the listing answer with `status`.
   */
  const github = (tagsOf: Record<string, Record<string, string>>, status = 200, failPage?: number) => {
    const seen: { method: string; path: string; auth?: string; body?: string }[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      const path = url.replace('https://api.github.com', '');
      const h = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ method: init?.method ?? 'GET', path, auth: h.Authorization, body: init?.body as string | undefined });
      if (path === '/app/installations/42/access_tokens') return new Response(JSON.stringify({ token: TOKEN, expires_at: '2099-01-01T00:00:00Z' }), { status: 201 });
      const repo = /^\/repos\/([^/]+\/[^/]+)\/tags/.exec(path)?.[1];
      if (!repo || !tagsOf[repo]) return new Response('{}', { status: 404 });
      const page = Number(/[&?]page=(\d+)/.exec(path)?.[1] ?? 1);
      if (status !== 200 || page === failPage) return new Response('{}', { status: status !== 200 ? status : 502 });
      const all = Object.entries(tagsOf[repo]).map(([name, sha]) => ({ name, commit: { sha } }));
      const headers: Record<string, string> = {};
      if (page * 100 < all.length) headers.link = `<https://api.github.com/repos/${repo}/tags?per_page=100&page=${page + 1}>; rel="next"`;
      return new Response(JSON.stringify(all.slice((page - 1) * 100, page * 100)), { status: 200, headers });
    }) as unknown as typeof fetch;
    return { fetchFn, seen };
  };
  const run = async (e: SelectorInput, tagsOf: Record<string, Record<string, string>>, status = 200, failPage?: number) => {
    const g = github(tagsOf, status, failPage);
    const r = await select(e, cfg, new ECSClient({}), (p, c) => githubRefType(p, c, g.fetchFn));
    return { r, ...g };
  };
  const refused = () => logged.map((l) => JSON.parse(l)).find((m) => m.AllowRefused === 1);

  it('admits a tag run (also an annotated tag: the list gives its commit)', async () => {
    const { r, seen } = await run(ev('acme/release', 'v1.2.3'), { 'acme/release': { 'v1.2.3': SHA, 'v1.2.2': OTHER } });
    expect(r.provider).toBe('grun-x/acme/fg-large');
    expect(refused()).toBeUndefined();
    expect(seen.map((x) => `${x.method} ${x.path}`)).toEqual(['POST /app/installations/42/access_tokens', 'GET /repos/acme/release/tags?per_page=100']);
  });

  it('mints a token for the one repository with the Metadata permission only, and uses it as a bearer', async () => {
    const { seen } = await run(ev('acme/release', 'v1.2.3'), { 'acme/release': { 'v1.2.3': SHA } });
    expect(JSON.parse(seen[0].body!)).toEqual({ repositories: ['release'], permissions: { metadata: 'read' } });
    expect(seen[1].auth).toBe(`Bearer ${TOKEN}`);
  });

  const many = (n: number, extra: Record<string, string> = {}) => {
    const t: Record<string, string> = {};
    for (let i = 0; i < n; i++) t[`t${i}`] = OTHER;
    return { ...t, ...extra };
  };

  it('admits a tag that is on page 2 or later of a repository with more than 100 tags', async () => {
    const { r, seen } = await run(ev('acme/release', 'v1.2.3'), { 'acme/release': many(250, { 'v1.2.3': SHA }) });
    expect(r.provider).toBe('grun-x/acme/fg-large');
    expect(seen.filter((x) => x.path.includes('/tags')).map((x) => x.path.split('?')[1])).toEqual(['per_page=100', 'per_page=100&page=2', 'per_page=100&page=3']);
  });

  it('refuses with tag_not_found when no page has the name (a branch), after reading every page', async () => {
    const { r, seen } = await run(ev('acme/release', 'v1.2.3'), { 'acme/release': many(250) });
    expect(r).toEqual({});
    expect(refused()).toMatchObject({ reason: 'tag_not_found' });
    expect(seen.filter((x) => x.path.includes('/tags'))).toHaveLength(3);
  });

  it('refuses with lookup_error, never tag_not_found, when the tag listing exceeds the cap', async () => {
    const { r, seen } = await run(ev('acme/release', 'v1.2.3'), { 'acme/release': many(1700) });
    expect(r).toEqual({});
    expect(refused()).toMatchObject({ reason: 'lookup_error' });
    expect(logged.some((l) => l.includes('RefTypeLookupFailed') && l.includes('more than 1500 tags'))).toBe(true);
    expect(seen.filter((x) => x.path.includes('/tags'))).toHaveLength(15);
    // even a tag that exists, but lies beyond the cap, is refused rather than admitted
    logged.length = 0;
    const beyond = await run(ev('acme/release', 'v1.2.3'), { 'acme/release': many(1700, { 'v1.2.3': SHA }) });
    expect(beyond.r).toEqual({});
    expect(refused()).toMatchObject({ reason: 'lookup_error' });
  });

  it('refuses with lookup_error when a page fails half way, even where the tag would be on a later page', async () => {
    const { r } = await run(ev('acme/release', 'v1.2.3'), { 'acme/release': many(250, { 'v1.2.3': SHA }) }, 200, 2);
    expect(r).toEqual({});
    expect(refused()).toMatchObject({ reason: 'lookup_error', repository: 'acme/release', ref: 'v1.2.3', headSha: SHA });
  });

  /** A GitHub whose tags listing answers `statuses` in turn (then 200 with the tag), and counts the token requests. */
  const flaky = (statuses: number[]) => {
    let tagCalls = 0;
    let posts = 0;
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posts++;
        return new Response(JSON.stringify({ token: `${TOKEN}-${posts}`, expires_at: '2099-01-01T00:00:00Z' }), { status: 201 });
      }
      const st = statuses[tagCalls++] ?? 200;
      return new Response(st === 200 ? JSON.stringify([{ name: 'v1.2.3', commit: { sha: SHA } }]) : '{}', { status: st });
    }) as unknown as typeof fetch;
    return { fetchFn, posts: () => posts };
  };

  it('on a 401 or 403 drops the cached token, mints a new one and retries once: admitted', async () => {
    for (const st of [401, 403]) {
      resetGithubCaches();
      logged.length = 0;
      const f = flaky([st]);
      const r = await select(ev('acme/release', 'v1.2.3'), cfg, new ECSClient({}), (p, c) => githubRefType(p, c, f.fetchFn));
      expect(r.provider).toBe('grun-x/acme/fg-large');
      expect(f.posts()).toBe(2);
      expect(refused()).toBeUndefined();
    }
  });

  it('refuses with lookup_error when the retry is refused too (one retry, not more)', async () => {
    resetGithubCaches();
    const f = flaky([401, 401, 401]);
    const r = await select(ev('acme/release', 'v1.2.3'), cfg, new ECSClient({}), (p, c) => githubRefType(p, c, f.fetchFn));
    expect(r).toEqual({});
    expect(refused()).toMatchObject({ reason: 'lookup_error' });
    expect(f.posts()).toBe(2);
  });

  it('does not retry a 500 or a 404', async () => {
    for (const st of [500, 404]) {
      resetGithubCaches();
      const f = flaky([st]);
      const r = await select(ev('acme/release', 'v1.2.3'), cfg, new ECSClient({}), (p, c) => githubRefType(p, c, f.fetchFn));
      expect(r).toEqual({});
      expect(f.posts()).toBe(1);
    }
  });

  it('prunes expired tokens from the cache when it writes a new one', async () => {
    resetGithubCaches();
    const past = new Date(Date.now() - 1000).toISOString();
    let n = 0;
    const fetchFn = (async (_u: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Response(JSON.stringify({ token: TOKEN, expires_at: n++ < 3 ? past : '2099-01-01T00:00:00Z' }), { status: 201 });
      return new Response(JSON.stringify([{ name: 'v1.2.3', commit: { sha: SHA } }]), { status: 200 });
    }) as unknown as typeof fetch;
    const look = (p: SelectorInput['payload'], c: SelectorConfig) => githubRefType(p, c, fetchFn);
    for (const repo of ['acme/release', 'acme/both', 'acme/deploy']) {
      await select(ev(repo, 'v1.2.3', { workflow_name: repo === 'acme/deploy' ? 'deploy' : 'release' }), cfg, new ECSClient({}), look).catch(() => undefined);
    }
    expect(cachedTokens()).toBeLessThanOrEqual(1); // each write removed the already expired ones
  });

  it('refuses with a fixed message when the App secret is not JSON, quoting none of it', async () => {
    resetGithubCaches();
    sm.on(GetSecretValueCommand, { SecretId: 'arn:gh' }).resolves({ SecretString: '{"appId": 7, SUPER-SECRET-CONTENT' });
    const r = await select(ev('acme/release', 'v1.2.3'), cfg, new ECSClient({}), (p, c) => githubRefType(p, c, github({}).fetchFn));
    expect(r).toEqual({});
    const out = [...logged, ...errors].join('\n');
    expect(refused()).toMatchObject({ reason: 'lookup_error' });
    expect(out).toContain('is not valid JSON');
    expect(out).not.toContain('SUPER-SECRET-CONTENT');
  });

  it('counts a tag_not_found refusal in Grun/RefTypeTagNotFound, and no other reason', async () => {
    await run(ev('acme/release', 'v1.2.3'), { 'acme/release': { 'v1.2.2': OTHER } });
    expect(logged.map((l) => JSON.parse(l)).filter((m) => m.RefTypeTagNotFound === 1)).toHaveLength(1);
    logged.length = 0;
    await run(ev('acme/release', 'v1.2.3'), { 'acme/release': { 'v1.2.3': OTHER } });
    expect(logged.some((l) => l.includes('RefTypeTagNotFound'))).toBe(false);
  });

  it('refuses a branch with the same name (no tag of it), reason tag_not_found, with repo, workflow, ref and sha', async () => {
    const { r } = await run(ev('acme/release', 'v1.2.3'), { 'acme/release': { 'v1.2.2': OTHER } });
    expect(r).toEqual({});
    expect(refused()).toMatchObject({
      reason: 'tag_not_found',
      refType: 'branch',
      repository: 'acme/release',
      workflow: 'release',
      ref: 'v1.2.3',
      headSha: SHA,
      organization: 'acme',
    });
  });

  it('refuses a tag at another commit than the job runs (a branch run that borrows the name), reason sha_mismatch', async () => {
    const { r } = await run(ev('acme/release', 'v1.2.3'), { 'acme/release': { 'v1.2.3': OTHER } });
    expect(r).toEqual({});
    expect(refused()).toMatchObject({ reason: 'sha_mismatch', ref: 'v1.2.3', headSha: SHA, repository: 'acme/release' });
  });

  it('refuses when GitHub fails (any status), reason lookup_error, and records the failure', async () => {
    for (const status of [403, 404, 500]) {
      logged.length = 0;
      const { r } = await run(ev('acme/release', 'v1.2.3'), { 'acme/release': { 'v1.2.3': SHA } }, status);
      expect(r).toEqual({});
      expect(refused()).toMatchObject({ reason: 'lookup_error', repository: 'acme/release', ref: 'v1.2.3', headSha: SHA });
      expect(logged.some((l) => l.includes('RefTypeLookupFailed'))).toBe(true);
    }
  });

  it('refuses when the installation token is refused, reason lookup_error', async () => {
    const fetchFn = (async () => new Response('{}', { status: 422 })) as unknown as typeof fetch;
    const r = await select(ev('acme/release', 'v1.2.3'), cfg, new ECSClient({}), (pl, c) => githubRefType(pl, c, fetchFn));
    expect(r).toEqual({});
    expect(refused()).toMatchObject({ reason: 'lookup_error' });
  });

  it('refuses the job of an organisation whose App is not configured (fail closed)', async () => {
    const r = await select(ev('acme/release', 'v1.2.3'), { ...cfg, githubApps: undefined }, new ECSClient({}), githubRefType);
    expect(r).toEqual({});
    expect(refused()).toMatchObject({ reason: 'lookup_error' });
  });

  it('keeps a branch row branch-only: a tag named master is refused (ref_type_mismatch), a branch is admitted', async () => {
    const e = ev('acme/deploy', 'master', { workflow_name: 'deploy' });
    const asTag = await run(e, { 'acme/deploy': { master: SHA } });
    expect(asTag.r).toEqual({});
    expect(refused()).toMatchObject({ reason: 'ref_type_mismatch', refType: 'tag' });
    const asBranch = await run(e, { 'acme/deploy': { 'v1.0.0': OTHER } });
    expect(asBranch.r.provider).toBe('grun-x/acme/fg-large');
  });

  it('does not let * cross a slash, and does not match vanilla: neither is asked of GitHub', async () => {
    for (const ref of ['v1/x', 'vanilla', 'ver-335']) {
      const { r, seen } = await run(ev('acme/release', ref), { 'acme/release': { [ref]: SHA } });
      expect(r).toEqual({});
      expect(seen).toEqual([]);
    }
  });

  it('keeps an entry without refTypes as it was: admitted whatever the ref is, and GitHub is not asked', async () => {
    const { r, seen } = await run(ev('acme/app', 'v1.2.3'), {});
    expect(r.provider).toBe('grun-x/acme/fg-large');
    expect(seen).toEqual([]);
    expect(sm.commandCalls(GetSecretValueCommand)).toHaveLength(0);
  });

  it('reads the App secrets once and the token once per repository while they are fresh', async () => {
    const g = github({ 'acme/release': { 'v1.2.3': SHA } });
    const look = (p: SelectorInput['payload'], c: SelectorConfig) => githubRefType(p, c, g.fetchFn);
    await select(ev('acme/release', 'v1.2.3'), cfg, new ECSClient({}), look);
    await select(ev('acme/release', 'v1.2.3'), cfg, new ECSClient({}), look);
    expect(sm.commandCalls(GetSecretValueCommand)).toHaveLength(2); // the two secrets, once
    expect(g.seen.filter((x) => x.method === 'POST')).toHaveLength(1);
    expect(g.seen.filter((x) => x.method === 'GET')).toHaveLength(2);
  });

  it('mints a new token when the cached one is within five minutes of expiring', async () => {
    const soon = new Date(Date.now() + 4 * 60_000).toISOString();
    let posts = 0;
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posts++;
        return new Response(JSON.stringify({ token: TOKEN, expires_at: posts === 1 ? soon : '2099-01-01T00:00:00Z' }), { status: 201 });
      }
      return new Response(JSON.stringify([{ name: 'v1.2.3', commit: { sha: SHA } }]), { status: 200 });
    }) as unknown as typeof fetch;
    const look = (p: SelectorInput['payload'], c: SelectorConfig) => githubRefType(p, c, fetchFn);
    await select(ev('acme/release', 'v1.2.3'), cfg, new ECSClient({}), look);
    await select(ev('acme/release', 'v1.2.3'), cfg, new ECSClient({}), look); // the first token had 4 min left: replaced
    await select(ev('acme/release', 'v1.2.3'), cfg, new ECSClient({}), look); // the second has a day: kept
    expect(posts).toBe(2);
  });

  it('never logs a token, a JWT or the private key, on success or failure', async () => {
    await run(ev('acme/release', 'v1.2.3'), { 'acme/release': { 'v1.2.3': SHA } });
    await run(ev('acme/release', 'v1.2.3'), { 'acme/release': { 'v1.2.3': OTHER } });
    await run(ev('acme/release', 'v1.2.3'), { 'acme/release': {} }, 500);
    resetGithubCaches();
    await run(ev('acme/release', 'v1.2.3'), { 'acme/release': { 'v1.2.3': SHA } }, 403);
    const out = [...logged, ...errors].join('\n');
    expect(out.length).toBeGreaterThan(0);
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain('PRIVATE KEY');
    expect(out).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/); // a JWT
    expect(out).not.toContain('Bearer');
  });

  it('has no logging call that mentions a token, a JWT or the key (source guard)', () => {
    for (const f of ['handler.ts', 'refs.ts']) {
      const src = fs.readFileSync(path.join(__dirname, '..', 'lambda', 'provider-selector', f), 'utf8');
      for (const line of src.split('\n')) {
        if (/console\.(log|error|warn|info)|metric\(/.test(line)) expect(line, `${f}: ${line}`).not.toMatch(/token|jwt|privateKey|\bpk\b|creds/i);
      }
    }
  });

  it('does not ask GitHub for a job no entry would admit anyway, nor for one an entry without refTypes admits', () => {
    expect(refTypeNeeded(ev('acme/release', 'main').payload, allow)).toBe(false); // ref does not match
    expect(refTypeNeeded(ev('acme/release', 'v1', { workflow_name: 'ci' }).payload, allow)).toBe(false); // workflow does not
    expect(refTypeNeeded(ev('acme/other', 'v1').payload, allow)).toBe(false); // repository is not listed
    expect(refTypeNeeded(ev('acme/app', 'v1').payload, allow)).toBe(false); // an entry without refTypes admits
    expect(refTypeNeeded(ev('acme/release', 'v1').payload, allow)).toBe(true);
    expect(refTypeNeeded(ev('acme/release', 'v1').payload, undefined)).toBe(false);
  });

  it('allowed(): an entry with refTypes needs the type to be one of them; unknown refuses; no refTypes ignores it', () => {
    const e = ev('acme/release', 'v1.2.3').payload;
    expect(allowed(e, allow)).toBe(false);
    expect(allowed(e, allow, 'branch')).toBe(false);
    expect(allowed(e, allow, 'tag')).toBe(true);
    const both = ev('acme/both', 'v1').payload;
    expect(allowed(both, allow, 'tag')).toBe(true);
    expect(allowed(both, allow, 'branch')).toBe(true);
    expect(allowed(both, allow)).toBe(false);
    const plain = ev('acme/app', 'v1').payload;
    expect([undefined, 'tag', 'branch'].map((t) => allowed(plain, allow, t as 'tag' | undefined))).toEqual([true, true, true]);
  });

  it('a tag-only entry does not shadow a second entry that admits the branch', () => {
    const two: AllowList = { acme: [{ repository: 'acme/x', refs: ['v*'], refTypes: ['tag'] }, { repository: 'acme/x', refs: ['v*'], refTypes: ['branch'] }] };
    const e = ev('acme/x', 'v1').payload;
    expect(allowed(e, two, 'tag')).toBe(true);
    expect(allowed(e, two, 'branch')).toBe(true);
    expect(allowed(e, two)).toBe(false);
  });

  it('reads refTypes strictly, and GITHUB_APPS', () => {
    const one = (refTypes: unknown) => JSON.stringify({ acme: [{ repository: 'acme/x', refTypes }] });
    expect(parseAllowList(one(['tag'])).acme).toEqual([{ repository: 'acme/x', refTypes: ['tag'] }]);
    expect(parseAllowList(one(['tag', 'branch'])).acme).toEqual([{ repository: 'acme/x', refTypes: ['tag', 'branch'] }]);
    for (const bad of [[], [''], ['Tag'], ['release'], ['tag', 'tag'], 'tag', [1]]) expect(() => parseAllowList(one(bad))).toThrow(/refTypes/);
    expect(parseGithubApps('{"Acme":{"githubSecretArn":"a","privateKeySecretArn":"b"}}')).toEqual({ acme: { githubSecretArn: 'a', privateKeySecretArn: 'b' } });
    for (const bad of ['x', '[]', '{"acme":{}}', '{"acme":{"githubSecretArn":"a"}}', '{"acme":null}', '{"A":{"githubSecretArn":"a","privateKeySecretArn":"b"},"a":{"githubSecretArn":"a","privateKeySecretArn":"b"}}']) {
      expect(() => parseGithubApps(bad)).toThrow(/GITHUB_APPS/);
    }
    const env = { CLUSTER_ARN: 'c', MAX_CONCURRENT_TASKS: '3', ON_EXCEED: 'skip', SHAPE_LABELS: 'fg-small', STACK_NAME: 's' };
    expect(loadConfig({ ...env, GITHUB_APPS: '{"acme":{"githubSecretArn":"a","privateKeySecretArn":"b"}}' }).githubApps).toEqual({ acme: { githubSecretArn: 'a', privateKeySecretArn: 'b' } });
    expect(loadConfig(env)).not.toHaveProperty('githubApps');
  });
});
