// Whether a job ran for a tag, which the workflow_job webhook does not say: its
// head_branch is the bare name for a tag push and for a branch push. What tells them
// apart is the repository's tags: this module lists them (GET /repos/{r}/tags, which
// needs only the Metadata permission; its commit.sha is the commit even for an
// annotated tag) and finds the job's head_branch among them.
//
// Pure of AWS: the selector and the requeue each bring their own GitHub caller.
import * as crypto from 'node:crypto';

export type RefType = 'tag' | 'branch';

export const REF_TYPES: readonly RefType[] = ['tag', 'branch'];

/** Why a ref check refused a job (the `reason` of the log line). */
export type RefReason = 'ref_type_mismatch' | 'tag_not_found' | 'sha_mismatch' | 'lookup_error';

/**
 * What the tags say about a job's ref: `tag` (a tag of the name exists and ends at the
 * job's commit), `branch` (no tag has the name), or
 * `sha_mismatch` (a tag has the name and ends at another commit: it moved, or the job is a
 * branch run that borrowed the name; refused whatever the entry asks for).
 */
export type RefCheck = { type: RefType } | { reason: 'sha_mismatch' };

/** A GitHub reply that was not 200; `status` lets the caller tell an expired token (401, 403) from the rest. */
export class GitHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GitHttpError';
  }
}

/** What a GitHub GET gave: its status and, on 200, the parsed body. */
export interface GitReply {
  status: number;
  body?: unknown;
  /** The path (`/repos/...`) of the next page, from the Link header's rel="next"; absent on the last page. */
  next?: string;
}

/** GET of an API path (starting with `/repos/`); any failure to answer throws. */
export type GitGet = (path: string) => Promise<GitReply>;

const PAGE = 100;
/** Pages read before giving up: 1500 tags. A repository with more throws (lookup_error) instead of guessing "no such tag". */
const MAX_PAGES = 15;

/**
 * What the repository's tags say about `name` at `headSha`. The listing is paged (100 a
 * page, not sorted by name): it follows the Link header's rel="next" until the name is found
 * or there is no next page. Throws, never answers, when the tags cannot be read in full:
 * any reply but 200 on any page, a network error, or more than MAX_PAGES pages. A name that
 * was not found among a truncated list is not "not a tag".
 */
export async function resolveRefType(get: GitGet, repository: string, name: string, headSha: string): Promise<RefCheck> {
  if (!name || !headSha) throw new Error('no ref name or commit to check');
  let path: string | undefined = `/repos/${repository}/tags?per_page=${PAGE}`;
  for (let page = 1; path; page++) {
    if (page > MAX_PAGES) throw new Error(`${repository} has more than ${MAX_PAGES * PAGE} tags: cannot tell a branch from a tag`);
    const r: GitReply = await get(path);
    if (r.status !== 200 || !Array.isArray(r.body)) throw new GitHttpError(r.status, `GitHub answered HTTP ${r.status} for page ${page} of the tags of ${repository}`);
    const hit = (r.body as { name?: string; commit?: { sha?: string } }[]).find((t) => t.name === name);
    if (hit) return hit.commit?.sha?.toLowerCase() === headSha.toLowerCase() ? { type: 'tag' } : { reason: 'sha_mismatch' };
    path = r.next;
  }
  return { type: 'branch' };
}

/**
 * The path of the rel="next" page of a Link header, or undefined when there is none. A next
 * URL outside the API base is an error: the token is never sent anywhere else.
 */
export function nextPage(link: string | null | undefined, base: string): string | undefined {
  if (!link) return undefined;
  for (const part of link.split(',')) {
    const m = /^\s*<([^>]+)>\s*;\s*rel="next"\s*$/.exec(part);
    if (!m) continue;
    if (!m[1].startsWith(`${base}/`)) throw new Error('the next page of a listing is not under the API base');
    return m[1].slice(base.length);
  }
  return undefined;
}

// ---- the App as GitHub sees it

/** A JWT of the App (RS256), valid for ten minutes. */
export function appJwt(appId: string, privateKey: string, nowS: number): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: nowS - 60, exp: nowS + 540, iss: appId })}`;
  const sig = crypto.createSign('RSA-SHA256').update(body).sign(privateKey).toString('base64url');
  return `${body}.${sig}`;
}

export function apiBase(domain: string | undefined): string {
  return !domain || domain === 'github.com' ? 'https://api.github.com' : `https://${domain}/api/v3`;
}

/**
 * A GitGet over fetch with a bearer token. A 404 is a reply; a network error or a
 * timeout rejects.
 */
export function gitGetWith(base: string, token: string, fetchFn: typeof fetch, signal?: AbortSignal): GitGet {
  return async (path) => {
    const res = await fetchFn(`${base}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' }, signal });
    return { status: res.status, body: res.status === 200 ? await res.json() : undefined, next: res.status === 200 ? nextPage(res.headers.get('link'), base) : undefined };
  };
}

/**
 * An installation token for ONE repository with the Metadata permission only (all the tags
 * listing needs), whatever else the App holds. A token is never logged.
 */
export async function installationToken(
  base: string,
  jwt: string,
  installationId: number,
  repositoryName: string,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<{ token: string; expiresAtMs: number }> {
  const res = await fetchFn(`${base}/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ repositories: [repositoryName], permissions: { metadata: 'read' } }),
    signal,
  });
  if (!res.ok) throw new Error(`installation token for ${installationId}: HTTP ${res.status}`);
  const b = (await res.json()) as { token?: string; expires_at?: string };
  if (!b.token) throw new Error(`installation token for ${installationId}: no token in the reply`);
  return { token: b.token, expiresAtMs: b.expires_at ? Date.parse(b.expires_at) : Date.now() + 30 * 60_000 };
}
