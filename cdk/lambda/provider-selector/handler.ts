// cdk-github-runners calls this synchronously for every queued job. It
// (1) routes the job to the provider of the right shape by label and
// (2) refuses the job when the cluster already runs the configured maximum
// number of tasks, and records that as a metric the stack alarms on, and
// (3) before either, refuses a job the organisation's allow-list does not name
// (repository, and when listed workflow, ref and ref type), recorded as a metric only, and
// (4) refuses the job when its organisation already runs ITS maximum number of
// tasks (a cap inside the shared one), so one organisation's burst cannot take
// every slot from another's release.
import { DescribeTasksCommand, ECSClient, ListTasksCommand } from '@aws-sdk/client-ecs';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { globMatches, globProblem } from './glob';
import { GitHttpError, REF_TYPES, type RefCheck, type RefReason, type RefType, apiBase, appJwt, gitGetWith, installationToken, resolveRefType } from './refs';

export type { RefType } from './refs';
export { globMatches };

export interface SelectorInput {
  payload: {
    workflow_job?: { labels?: string[]; workflow_name?: string | null; head_branch?: string | null; head_sha?: string | null };
    repository?: { full_name?: string };
    organization?: { login?: string };
    installation?: { id?: number };
  };
  /** provider construct path -> labels */
  providers: Record<string, string[]>;
  defaultProvider?: string;
  defaultLabels?: string[];
}

export interface SelectorResult {
  provider?: string;
  labels?: string[];
}

/** One allowed repository of an organisation; workflows and refs, when present, narrow it. */
export interface AllowEntry {
  /**
   * owner/name, compared case-insensitively, or `owner/*`: every repository of the
   * owner (the organisation). An `owner/*` entry must narrow by workflows or refs:
   * with neither it would admit everything, which is an organisation without a list.
   */
  repository: string;
  /** Workflow names, compared exactly (case-sensitive). */
  workflows?: string[];
  /** Globs over workflow_job.head_branch (a tag name for a tag push); see glob.ts (`*` stops at `/`, `**` crosses it, `[0-9]` is a class). */
  refs?: string[];
  /** Globs of the same kind the ref must match none of; checked after refs. Absent: no ref is excluded. */
  refsExclude?: string[];
  /**
   * What the ref must be: `tag`, `branch` or both. The webhook's head_branch is the bare name
   * for a tag push and for a branch push; this asks GitHub (its tags, see refs.ts) and refuses
   * the job when it cannot tell (fail closed). Absent: any ref, as before, and no GitHub call.
   */
  refTypes?: RefType[];
}

/** The App secrets of one organisation, as the selector reads them to ask GitHub about a ref. */
export interface GithubApp {
  githubSecretArn: string;
  privateKeySecretArn: string;
}

/**
 * Organisation login (lowercase) -> its GitHub App secrets. Only organisations with a
 * `refTypes` row are in it; absent or missing: such a row admits nothing (fail closed).
 */
export type GithubApps = Record<string, GithubApp>;

/**
 * Organisation login (lowercase) -> its allow-list. null: the organisation is
 * known and unrestricted. A login that is not a key is refused (fail closed).
 */
export type AllowList = Record<string, AllowEntry[] | null>;

export interface SelectorConfig {
  clusterArn: string;
  maxConcurrentTasks: number;
  onExceed: 'skip' | 'defer';
  /** Shape labels from smallest to largest. */
  shapeLabels: string[];
  stackName: string;
  /** Absent: no organisation has an allow-list and every job is considered. */
  allow?: AllowList;
  /**
   * Organisation login (lowercase) -> the most tasks of its own that may run at once,
   * inside maxConcurrentTasks. An organisation that is not a key has only the shared cap.
   */
  orgCaps?: Record<string, number>;
  /** The tag the tasks of an organisation carry, whose value is the organisation's name. */
  orgTagKey?: string;
  /** Where to find the Apps that answer "tag or branch" for an entry with `refTypes`. */
  githubApps?: GithubApps;
}

/** An `owner/*` repository: every repository of the owner. */
const WILDCARD_REPOSITORY = /^[^/\s*]+\/\*$/;
const NAMED_REPOSITORY = /^[^/\s*]+\/[^/\s*]+$/;

/**
 * The allow list the stack built into this bundle: esbuild replaces GRUN_ALLOW_LIST with the
 * JSON text at bundle time (the code asset has no 4 KB ceiling, a Lambda's environment has).
 * Not defined when the code runs unbundled, as in a test, or when no organisation has a list.
 */
declare const GRUN_ALLOW_LIST: string | undefined;

let memo: { text: string; value: AllowList } | undefined;

/**
 * The allow list of this function, or undefined when it has none: the text built into the
 * bundle, else the plain ALLOW_LIST variable (kept by the stack for a while: an update can run
 * the previous code with the new configuration). Parsed once per container: the text of a
 * container never changes. The stack sets ALLOW_LIST_EXPECTED when any organisation has a list;
 * then a missing list throws, so the invocation fails and admits nothing, where a missing list
 * would otherwise admit everything.
 */
export function readAllowList(env: NodeJS.ProcessEnv = process.env): AllowList | undefined {
  const text = typeof GRUN_ALLOW_LIST === 'string' && GRUN_ALLOW_LIST !== '' ? GRUN_ALLOW_LIST : env.ALLOW_LIST;
  if (!text) {
    if (env.ALLOW_LIST_EXPECTED) throw new Error('ALLOW_LIST_EXPECTED is set but no allow list is built in and ALLOW_LIST is not set: refusing to run without it');
    return undefined;
  }
  if (memo?.text !== text) memo = { text, value: parseAllowList(text) };
  return memo.value;
}

/** Strict reader of the ALLOW_LIST variable: malformed JSON or a wrong shape throws. */
export function parseAllowList(text: string): AllowList {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`ALLOW_LIST is not valid JSON: ${(e as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('ALLOW_LIST must be a JSON object keyed by organisation');
  const strings = (v: unknown, what: string): string[] => {
    if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== 'string' || x === '')) {
      throw new Error(`ALLOW_LIST ${what} must be a non-empty list of non-empty strings`);
    }
    return v as string[];
  };
  const out: AllowList = {};
  for (const [org, entries] of Object.entries(raw)) {
    const key = org.toLowerCase();
    if (key in out) throw new Error(`ALLOW_LIST names organisation ${key} twice`);
    if (entries === null) {
      out[key] = null;
      continue;
    }
    if (!Array.isArray(entries) || entries.length === 0) throw new Error(`ALLOW_LIST ${org} must be null or a non-empty list`);
    out[key] = entries.map((e: unknown, i): AllowEntry => {
      const where = `${org}[${i}]`;
      if (typeof e !== 'object' || e === null || Array.isArray(e)) throw new Error(`ALLOW_LIST ${where} must be an object`);
      const o = e as Record<string, unknown>;
      for (const k of Object.keys(o)) {
        if (!['repository', 'workflows', 'refs', 'refsExclude', 'refTypes'].includes(k)) throw new Error(`ALLOW_LIST ${where} has unknown key ${k}`);
      }
      if (typeof o.repository !== 'string' || !(NAMED_REPOSITORY.test(o.repository) || WILDCARD_REPOSITORY.test(o.repository))) {
        throw new Error(`ALLOW_LIST ${where}.repository must be owner/name or owner/*`);
      }
      const entry: AllowEntry = { repository: o.repository };
      if (o.workflows !== undefined) entry.workflows = strings(o.workflows, `${where}.workflows`);
      if (o.refs !== undefined) entry.refs = strings(o.refs, `${where}.refs`);
      if (o.refsExclude !== undefined) entry.refsExclude = strings(o.refsExclude, `${where}.refsExclude`);
      for (const g of [...(entry.refs ?? []), ...(entry.refsExclude ?? [])]) {
        const bad = globProblem(g);
        if (bad) throw new Error(`ALLOW_LIST ${where}: ${bad}`);
      }
      if (o.refTypes !== undefined) {
        const types = strings(o.refTypes, `${where}.refTypes`);
        const bad = types.find((t) => !REF_TYPES.includes(t as RefType));
        if (bad !== undefined) throw new Error(`ALLOW_LIST ${where}.refTypes has unknown type ${bad} (tag or branch)`);
        if (new Set(types).size !== types.length) throw new Error(`ALLOW_LIST ${where}.refTypes names a type twice`);
        entry.refTypes = types as RefType[];
      }
      if (WILDCARD_REPOSITORY.test(entry.repository) && !entry.workflows && !entry.refs) {
        throw new Error(`ALLOW_LIST ${where}: ${entry.repository} needs workflows or refs (without either, leave the organisation without a list)`);
      }
      return entry;
    });
  }
  return out;
}

/** Strict reader of the ORG_CAPS variable: an object of organisation -> positive integer. */
export function parseOrgCaps(text: string): Record<string, number> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`ORG_CAPS is not valid JSON: ${(e as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('ORG_CAPS must be a JSON object keyed by organisation');
  const out: Record<string, number> = {};
  for (const [org, n] of Object.entries(raw)) {
    const key = org.toLowerCase();
    if (key in out) throw new Error(`ORG_CAPS names organisation ${key} twice`);
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) throw new Error(`ORG_CAPS ${org} must be a positive integer`);
    out[key] = n;
  }
  return out;
}

/** Strict reader of the GITHUB_APPS variable: an object of organisation -> the ARNs of its App's two secrets. */
export function parseGithubApps(text: string): GithubApps {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`GITHUB_APPS is not valid JSON: ${(e as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('GITHUB_APPS must be a JSON object keyed by organisation');
  const out: GithubApps = {};
  for (const [org, v] of Object.entries(raw)) {
    const key = org.toLowerCase();
    if (key in out) throw new Error(`GITHUB_APPS names organisation ${key} twice`);
    const o = v as Record<string, unknown> | null;
    if (typeof o !== 'object' || o === null || typeof o.githubSecretArn !== 'string' || !o.githubSecretArn || typeof o.privateKeySecretArn !== 'string' || !o.privateKeySecretArn) {
      throw new Error(`GITHUB_APPS ${org} must have githubSecretArn and privateKeySecretArn`);
    }
    out[key] = { githubSecretArn: o.githubSecretArn, privateKeySecretArn: o.privateKeySecretArn };
  }
  return out;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SelectorConfig {
  const need = (k: string): string => {
    const v = env[k];
    if (!v) throw new Error(`${k} is not set`);
    return v;
  };
  const allow = readAllowList(env);
  const orgCaps = env.ORG_CAPS ? parseOrgCaps(env.ORG_CAPS) : undefined;
  const githubApps = env.GITHUB_APPS ? parseGithubApps(env.GITHUB_APPS) : undefined;
  if (orgCaps && Object.keys(orgCaps).length > 0 && !env.ORG_TAG_KEY) throw new Error('ORG_TAG_KEY is not set (ORG_CAPS needs it)');
  return {
    clusterArn: need('CLUSTER_ARN'),
    maxConcurrentTasks: Number(need('MAX_CONCURRENT_TASKS')),
    onExceed: need('ON_EXCEED') === 'defer' ? 'defer' : 'skip',
    shapeLabels: need('SHAPE_LABELS').split(','),
    stackName: need('STACK_NAME'),
    ...(allow ? { allow } : {}),
    ...(orgCaps && Object.keys(orgCaps).length > 0 ? { orgCaps, orgTagKey: env.ORG_TAG_KEY } : {}),
    ...(githubApps && Object.keys(githubApps).length > 0 ? { githubApps } : {}),
  };
}

/** `owner/name` equals the repository; `owner/*` matches any repository of the owner. Both lowercase-compared. */
function repositoryMatches(entry: string, repository: string | undefined): boolean {
  if (!repository) return false;
  const e = entry.toLowerCase();
  if (e.endsWith('/*')) {
    const owner = e.slice(0, -1); // keeps the slash: acme/ does not match acme-evil/x
    return repository.startsWith(owner) && repository.length > owner.length && !repository.slice(owner.length).includes('/');
  }
  return e === repository;
}

/** Stands for "whatever the ref's type turns out to be", to ask whether it matters. */
const ANY_REF_TYPE = 'any';

function admits(payload: SelectorInput['payload'], allow: AllowList | undefined, refType: RefType | typeof ANY_REF_TYPE | undefined): boolean {
  if (!allow || Object.keys(allow).length === 0) return true;
  const org = payload.organization?.login?.toLowerCase();
  if (!org || !(org in allow)) return false;
  const entries = allow[org];
  if (entries === null) return true;
  const repository = payload.repository?.full_name?.toLowerCase();
  const workflow = payload.workflow_job?.workflow_name ?? undefined;
  const ref = payload.workflow_job?.head_branch ?? '';
  return entries.some(
    (e) =>
      repositoryMatches(e.repository, repository) &&
      (!e.workflows || (workflow !== undefined && e.workflows.includes(workflow))) &&
      (!e.refs || e.refs.some((g) => globMatches(g, ref))) &&
      (!e.refsExclude || !e.refsExclude.some((g) => globMatches(g, ref))) &&
      (!e.refTypes || refType === ANY_REF_TYPE || (refType !== undefined && e.refTypes.includes(refType))),
  );
}

/**
 * Whether the allow-list admits the job. With no list at all everything is
 * admitted. With a list, an organisation that is not in it is refused, one
 * marked unrestricted (null) is admitted, and otherwise the job's repository
 * must match an entry, and that entry's workflows and refs when it names them,
 * and none of its refsExclude: `v*` with refsExclude `v*-*` admits v1.2.3 and
 * not v1.2.3-rc.1, which the glob syntax alone cannot say. An entry `owner/*`
 * matches every repository of that owner, so a new repository of the organisation
 * needs no change to the list.
 *
 * An entry with `refTypes` also needs the type of the ref (`refType`), which the
 * webhook does not carry (see refTypeNeeded): when it is not known (undefined) or not
 * one of the entry's, the entry admits nothing. An entry without `refTypes` ignores it.
 */
export function allowed(payload: SelectorInput['payload'], allow: AllowList | undefined, refType?: RefType): boolean {
  return admits(payload, allow, refType);
}

/**
 * Whether the ref type decides this job: it would be admitted if only the type is right,
 * and no entry that ignores the type admits it. Then the caller must find out (GitHub)
 * before it calls allowed(); otherwise it must not spend the call.
 */
export function refTypeNeeded(payload: SelectorInput['payload'], allow: AllowList | undefined): boolean {
  return admits(payload, allow, ANY_REF_TYPE) && !admits(payload, allow, undefined);
}

/**
 * The provider whose labels cover the job's shape label. A job naming two
 * shapes gets the larger one. A job that names none keeps cdk-github-runners'
 * default choice.
 */
export function route(input: SelectorInput, shapeLabels: string[]): SelectorResult {
  const jobLabels = (input.payload.workflow_job?.labels ?? []).map((l) => l.toLowerCase());
  const wanted = shapeLabels.filter((s) => jobLabels.includes(s)).pop();
  if (wanted) {
    const provider = Object.keys(input.providers)
      .sort()
      .find((p) => input.providers[p].map((l) => l.toLowerCase()).includes(wanted));
    if (provider) return { provider, labels: input.providers[provider] };
  }
  if (input.defaultProvider && input.defaultLabels) return { provider: input.defaultProvider, labels: input.defaultLabels };
  return {};
}

/** Tasks that are pending, provisioning or running in the cluster. */
export async function runningTasks(ecs: ECSClient, clusterArn: string, stopAfter: number): Promise<number> {
  let count = 0;
  let nextToken: string | undefined;
  do {
    const out = await ecs.send(new ListTasksCommand({ cluster: clusterArn, desiredStatus: 'RUNNING', nextToken }));
    count += out.taskArns?.length ?? 0;
    nextToken = out.nextToken;
  } while (nextToken && count < stopAfter);
  return count;
}

/**
 * Tasks of one organisation that are pending, provisioning or running: those whose
 * tag `tagKey` equals the organisation (case-insensitively). ECS lists task ARNs
 * only for the whole cluster, so the tags come from DescribeTasks, 100 at a time.
 * Stops reading once the count has passed `stopAfter`.
 */
export async function runningTasksOf(ecs: ECSClient, clusterArn: string, tagKey: string, org: string, stopAfter: number): Promise<number> {
  const want = org.toLowerCase();
  let count = 0;
  let nextToken: string | undefined;
  do {
    const page = await ecs.send(new ListTasksCommand({ cluster: clusterArn, desiredStatus: 'RUNNING', nextToken }));
    nextToken = page.nextToken;
    const arns = page.taskArns ?? [];
    for (let i = 0; i < arns.length; i += 100) {
      const described = await ecs.send(new DescribeTasksCommand({ cluster: clusterArn, tasks: arns.slice(i, i + 100), include: ['TAGS'] }));
      count += (described.tasks ?? []).filter((t) => (t.tags ?? []).some((x) => x.key === tagKey && x.value?.toLowerCase() === want)).length;
    }
  } while (nextToken && count < stopAfter);
  return count;
}

/** One line in CloudWatch embedded metric format; Logs turns it into a metric. */
function metric(name: string, stackName: string, extra: Record<string, unknown>): void {
  console.log(
    JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [{ Namespace: 'Grun', Dimensions: [['Stack']], Metrics: [{ Name: name, Unit: 'Count' }] }],
      },
      Stack: stackName,
      [name]: 1,
      ...extra,
    }),
  );
}

/** What GitHub says about the job's ref; throws when it cannot be told. See refs.ts. */
export type RefTypeLookup = (payload: SelectorInput['payload'], config: SelectorConfig) => Promise<RefCheck>;

/** Installation tokens by installation and repository, until five minutes before they expire (a warm Lambda reuses them). Never logged. */
const tokens = new Map<string, { token: string; expiresAtMs: number }>();
const TOKEN_MARGIN_MS = 5 * 60_000;
/** The App's id, domain and key by organisation, read from Secrets Manager at most this often per container. */
const appCache = new Map<string, { domain?: string; appId: string; privateKey: string; atMs: number }>();
const APP_TTL_MS = 15 * 60_000;
const sm = new SecretsManagerClient({});

/** Total time one lookup may take: the function's timeout is 10 s and the rest of the selection needs a little. */
const LOOKUP_MS = 7_000;

/** Test hook: how many installation tokens are cached. */
export function cachedTokens(): number {
  return tokens.size;
}

/** Test hook: forget the cached tokens and App secrets. */
export function resetGithubCaches(): void {
  tokens.clear();
  appCache.clear();
}

/** Asks GitHub, as the organisation's App, whether the job's head_branch is a tag at the job's commit. Throws on any failure. */
export async function githubRefType(payload: SelectorInput['payload'], config: SelectorConfig, fetchFn: typeof fetch = fetch): Promise<RefCheck> {
  const org = payload.organization?.login?.toLowerCase();
  const repository = payload.repository?.full_name;
  const name = payload.workflow_job?.head_branch;
  const sha = payload.workflow_job?.head_sha;
  const installationId = payload.installation?.id;
  if (!org || !repository || !name || !sha || !installationId) throw new Error('the webhook payload lacks the organisation, repository, head_branch, head_sha or installation');
  const app = config.githubApps?.[org];
  if (!app) throw new Error(`no GitHub App secrets are configured for ${org}`);
  const signal = AbortSignal.timeout(LOOKUP_MS);
  const key = `${installationId}/${repository.toLowerCase()}`;

  /** The App's id, domain and key; read at most every APP_TTL_MS. A secret that is not JSON says so without quoting it. */
  const credentials = async () => {
    let creds = appCache.get(org);
    if (creds && Date.now() - creds.atMs <= APP_TTL_MS) return creds;
    const [gh, pk] = await Promise.all([
      sm.send(new GetSecretValueCommand({ SecretId: app.githubSecretArn })),
      sm.send(new GetSecretValueCommand({ SecretId: app.privateKeySecretArn })),
    ]);
    let g: { domain?: string; appId?: string | number };
    try {
      g = JSON.parse(gh.SecretString ?? '{}');
    } catch {
      throw new Error(`the GitHub App secret of ${org} is not valid JSON`);
    }
    if (!g || typeof g !== 'object' || !g.appId || !pk.SecretString) throw new Error(`the GitHub App secrets of ${org} are not set`);
    creds = { domain: g.domain, appId: String(g.appId), privateKey: pk.SecretString, atMs: Date.now() };
    appCache.set(org, creds);
    return creds;
  };
  /** The installation token for the repository: the cached one while it has more than TOKEN_MARGIN_MS left, else a new one. */
  const token = async (fresh: boolean) => {
    const cached = fresh ? undefined : tokens.get(key);
    if (cached && cached.expiresAtMs - Date.now() >= TOKEN_MARGIN_MS) return cached.token;
    const creds = await credentials();
    const t = await installationToken(apiBase(creds.domain), appJwt(creds.appId, creds.privateKey, Math.floor(Date.now() / 1000)), installationId, repository.split('/')[1], fetchFn, signal);
    for (const [k, v] of tokens) if (v.expiresAtMs <= Date.now()) tokens.delete(k); // expired entries do not pile up in a warm container
    tokens.set(key, t);
    return t.token;
  };

  const check = async (tok: string) => resolveRefType(gitGetWith(apiBase((await credentials()).domain), tok, fetchFn, signal), repository, name, sha);
  try {
    return await check(await token(false));
  } catch (e) {
    // A token that GitHub refuses (revoked, or the App's permissions changed) is dropped and replaced once; a second refusal fails closed.
    if (!(e instanceof GitHttpError) || (e.status !== 401 && e.status !== 403)) throw e;
    tokens.delete(key);
    appCache.delete(org); // the App's key may have been rotated too
    return check(await token(true));
  }
}

export async function select(
  input: SelectorInput,
  config: SelectorConfig,
  ecs: ECSClient = new ECSClient({}),
  lookup: RefTypeLookup = githubRefType,
): Promise<SelectorResult> {
  // The type of the ref, only for a job an entry with refTypes would decide; any failure is "unknown", which refuses.
  const needed = refTypeNeeded(input.payload, config.allow);
  let check: RefCheck | undefined;
  let reason: RefReason | undefined;
  const where = {
    organization: input.payload.organization?.login,
    repository: input.payload.repository?.full_name,
    workflow: input.payload.workflow_job?.workflow_name,
    ref: input.payload.workflow_job?.head_branch,
    headSha: input.payload.workflow_job?.head_sha,
  };
  if (needed) {
    try {
      check = await lookup(input.payload, config);
    } catch (e) {
      reason = 'lookup_error';
      // The message is ours or the SDK's and carries no token; the credentials are never put in one.
      metric('RefTypeLookupFailed', config.stackName, { ...where, reason, error: String((e as Error)?.message ?? e) });
    }
  }
  const refType = check && 'type' in check ? check.type : undefined;
  // Before routing and capacity: a refused job spends neither.
  if (!allowed(input.payload, config.allow, refType)) {
    if (needed && !reason) {
      if (check && 'reason' in check) reason = check.reason;
      else reason = refType === 'tag' ? 'ref_type_mismatch' : 'tag_not_found';
    }
    // A tag row that met a name with no tag: a branch run in a tag's clothes, or a tag not yet visible. Counted; no alarm.
    if (reason === 'tag_not_found') metric('RefTypeTagNotFound', config.stackName, where);
    metric('AllowRefused', config.stackName, { ...where, ...(needed ? { reason, refType: refType ?? 'unknown' } : {}) });
    return {};
  }
  const chosen = route(input, config.shapeLabels);
  if (!chosen.provider) return chosen; // nothing to start: no capacity is spent on it

  const running = await runningTasks(ecs, config.clusterArn, config.maxConcurrentTasks);
  if (running >= config.maxConcurrentTasks) {
    metric('CapRefused', config.stackName, {
      running,
      max: config.maxConcurrentTasks,
      action: config.onExceed,
      repository: input.payload.repository?.full_name,
    });
    if (config.onExceed === 'defer') {
      // A failed delivery is redelivered by cdk-github-runners for 30 minutes.
      throw new Error(`task cap reached (${running}/${config.maxConcurrentTasks}); deferring`);
    }
    return {};
  }

  // Inside the shared cap: the organisation's own.
  const org = input.payload.organization?.login?.toLowerCase();
  const orgCap = org ? config.orgCaps?.[org] : undefined;
  if (org && orgCap !== undefined && config.orgTagKey) {
    const own = await runningTasksOf(ecs, config.clusterArn, config.orgTagKey, org, orgCap);
    if (own >= orgCap) {
      metric('OrgCapRefused', config.stackName, {
        organization: org,
        running: own,
        max: orgCap,
        action: config.onExceed,
        repository: input.payload.repository?.full_name,
      });
      if (config.onExceed === 'defer') {
        throw new Error(`task cap of ${org} reached (${own}/${orgCap}); deferring`);
      }
      return {};
    }
  }
  return chosen;
}

export const handler = async (event: SelectorInput): Promise<SelectorResult> => select(event, loadConfig());
