import { describe, expect, it } from 'vitest';
import { GitGet, GitReply, appJwt, installationToken, nextPage, resolveRefType } from '../lambda/provider-selector/refs';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

/** A repository whose tags are `tags` (name -> commit), served 100 a page, newest first; the paths asked are recorded. */
const repo = (tags: Record<string, string>, fail?: (path: string) => GitReply | Error | undefined): { get: GitGet; calls: string[] } => {
  const calls: string[] = [];
  const all = Object.entries(tags).map(([name, sha]) => ({ name, commit: { sha } }));
  const get: GitGet = async (path) => {
    calls.push(path);
    const f = fail?.(path);
    if (f instanceof Error) throw f;
    if (f) return f;
    const page = Number(/[&?]page=(\d+)/.exec(path)?.[1] ?? 1);
    const more = page * 100 < all.length;
    return { status: 200, body: all.slice((page - 1) * 100, page * 100), next: more ? `/repos/acme/app/tags?per_page=100&page=${page + 1}` : undefined };
  };
  return { get, calls };
};

describe('resolveRefType', () => {
  it('says tag for a tag of the name at the job\'s commit (case-insensitively); an annotated tag is listed at its commit', async () => {
    const { get } = repo({ 'v1.2.2': OTHER, 'v1.2.3': SHA.toUpperCase() });
    expect(await resolveRefType(get, 'acme/app', 'v1.2.3', SHA)).toEqual({ type: 'tag' });
  });

  it('says branch when no tag has the name: a branch called v1.2.3 is not a tag', async () => {
    const { get } = repo({ 'v1.2.2': OTHER });
    expect(await resolveRefType(get, 'acme/app', 'v1.2.3', SHA)).toEqual({ type: 'branch' });
    expect(await resolveRefType(repo({}).get, 'acme/app', 'main', SHA)).toEqual({ type: 'branch' });
  });

  it('says sha_mismatch for a tag of the name at another commit (moved, or a branch run that borrowed the name)', async () => {
    const { get } = repo({ 'v1.2.3': OTHER });
    expect(await resolveRefType(get, 'acme/app', 'v1.2.3', SHA)).toEqual({ reason: 'sha_mismatch' });
  });

  it('does not take a prefix or a longer name for the tag', async () => {
    const { get } = repo({ 'v1.2.30': SHA, 'v1.2': SHA, 'xv1.2.3': SHA });
    expect(await resolveRefType(get, 'acme/app', 'v1.2.3', SHA)).toEqual({ type: 'branch' });
  });

  it('reads on to the next page until the tag is found, and stops there', async () => {
    const tags: Record<string, string> = {};
    for (let i = 0; i < 250; i++) tags[`t${i}`] = OTHER;
    tags['v1.2.3'] = SHA; // on page 3
    const { get, calls } = repo(tags);
    expect(await resolveRefType(get, 'acme/app', 'v1.2.3', SHA)).toEqual({ type: 'tag' });
    expect(calls).toHaveLength(3);
    const none = repo(tags);
    expect(await resolveRefType(none.get, 'acme/app', 'v9', SHA)).toEqual({ type: 'branch' });
    expect(none.calls).toHaveLength(3); // the last page is short: the list is complete
  });

  it('throws instead of saying "no such tag" when the list is cut short (more than 15 pages)', async () => {
    const tags: Record<string, string> = {};
    for (let i = 0; i < 1600; i++) tags[`t${i}`] = OTHER;
    await expect(resolveRefType(repo(tags).get, 'acme/app', 'v9', SHA)).rejects.toThrow(/more than 1500 tags/);
  });

  it('throws on any reply but 200, and on a network error (the caller fails closed)', async () => {
    for (const status of [401, 403, 404, 429, 500, 502]) {
      await expect(resolveRefType(repo({}, () => ({ status })).get, 'acme/app', 'v1', SHA)).rejects.toThrow(new RegExp(`HTTP ${status}`));
    }
    await expect(resolveRefType(repo({}, () => new Error('ECONNRESET')).get, 'acme/app', 'v1', SHA)).rejects.toThrow(/ECONNRESET/);
    await expect(resolveRefType(repo({}, () => ({ status: 200, body: { not: 'a list' } })).get, 'acme/app', 'v1', SHA)).rejects.toThrow(/HTTP 200/);
  });

  it('follows rel="next" even when a page is short, and stops at the page without one', async () => {
    const pages: Record<string, GitReply> = {
      '/repos/acme/app/tags?per_page=100': { status: 200, body: [{ name: 'a', commit: { sha: OTHER } }], next: '/repos/acme/app/tags?per_page=100&page=2' },
      '/repos/acme/app/tags?per_page=100&page=2': { status: 200, body: [], next: '/repos/acme/app/tags?per_page=100&page=3' },
      '/repos/acme/app/tags?per_page=100&page=3': { status: 200, body: [{ name: 'v1', commit: { sha: SHA } }] },
    };
    const calls: string[] = [];
    const get: GitGet = async (p) => (calls.push(p), pages[p] ?? { status: 404 });
    expect(await resolveRefType(get, 'acme/app', 'v1', SHA)).toEqual({ type: 'tag' });
    expect(calls).toHaveLength(3);
    const none = await resolveRefType(async (p) => pages[p] && p.includes('page=3') ? { status: 200, body: [] } : (pages[p] ?? { status: 404 }), 'acme/app', 'zz', SHA);
    expect(none).toEqual({ type: 'branch' });
  });

  it('throws when a page fails half way, whatever the pages before it said', async () => {
    const tags: Record<string, string> = {};
    for (let i = 0; i < 250; i++) tags[`t${i}`] = OTHER;
    const mid = repo(tags, (p) => (p.includes('page=2') ? { status: 502 } : undefined));
    await expect(resolveRefType(mid.get, 'acme/app', 'v9', SHA)).rejects.toThrow(/HTTP 502 for page 2/);
    const net = repo(tags, (p) => (p.includes('page=3') ? new Error('ECONNRESET') : undefined));
    await expect(resolveRefType(net.get, 'acme/app', 'v9', SHA)).rejects.toThrow(/ECONNRESET/);
  });

  it('reads exactly 15 pages and throws on the 16th: at the cap a name not found is not "not a tag"', async () => {
    const tags: Record<string, string> = {};
    for (let i = 0; i < 1600; i++) tags[`t${i}`] = OTHER;
    const c = repo(tags);
    await expect(resolveRefType(c.get, 'acme/app', 'v9', SHA)).rejects.toThrow(/more than 1500 tags/);
    expect(c.calls).toHaveLength(15);
    // a tag on page 15 is still found; exactly 1500 tags end without a next link and say branch
    const edge: Record<string, string> = {};
    for (let i = 0; i < 1499; i++) edge[`t${i}`] = OTHER;
    edge['v1'] = SHA;
    expect(await resolveRefType(repo(edge).get, 'acme/app', 'v1', SHA)).toEqual({ type: 'tag' });
    const full: Record<string, string> = {};
    for (let i = 0; i < 1500; i++) full[`t${i}`] = OTHER;
    expect(await resolveRefType(repo(full).get, 'acme/app', 'v9', SHA)).toEqual({ type: 'branch' });
  });

  it('parses the Link header and refuses a next page outside the API base', () => {
    const base = 'https://api.github.com';
    const link = '<https://api.github.com/repositories/1/tags?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/1/tags?per_page=100&page=9>; rel="last"';
    expect(nextPage(link, base)).toBe('/repositories/1/tags?per_page=100&page=2');
    expect(nextPage('<https://api.github.com/x?page=1>; rel="prev"', base)).toBeUndefined();
    expect(nextPage(null, base)).toBeUndefined();
    expect(() => nextPage('<https://evil.example/x>; rel="next"', base)).toThrow(/not under the API base/);
    expect(() => nextPage('<https://api.github.com.evil.example/x>; rel="next"', base)).toThrow();
  });

  it('needs only the tags endpoint (Metadata read): no git refs, no branches', async () => {
    const { get, calls } = repo({ v1: SHA });
    await resolveRefType(get, 'acme/app', 'v1', SHA);
    expect(calls).toEqual(['/repos/acme/app/tags?per_page=100']);
  });

  it('throws without a name or a commit', async () => {
    await expect(resolveRefType(repo({}).get, 'acme/app', '', SHA)).rejects.toThrow();
    await expect(resolveRefType(repo({}).get, 'acme/app', 'v1', '')).rejects.toThrow();
  });
});

describe('the App', () => {
  it('signs a JWT of the App that is valid for ten minutes', async () => {
    const { generateKeyPairSync, createVerify } = await import('node:crypto');
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwt = appJwt('123', privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), 1000);
    const [h, b, sig] = jwt.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(b, 'base64url').toString())).toEqual({ iat: 940, exp: 1540, iss: '123' });
    expect(createVerify('RSA-SHA256').update(`${h}.${b}`).verify(publicKey, Buffer.from(sig, 'base64url'))).toBe(true);
  });

  it('asks for a token of one repository with the Metadata permission only', async () => {
    let sent: { url: string; init?: RequestInit } | undefined;
    const fetchFn = (async (url: string, init?: RequestInit) => {
      sent = { url, init };
      return new Response(JSON.stringify({ token: 't', expires_at: '2026-12-08T11:00:00Z' }), { status: 201 });
    }) as unknown as typeof fetch;
    const t = await installationToken('https://api.github.com', 'jwt', 42, 'app', fetchFn);
    expect(t).toEqual({ token: 't', expiresAtMs: Date.parse('2026-12-08T11:00:00Z') });
    expect(sent!.url).toBe('https://api.github.com/app/installations/42/access_tokens');
    expect(JSON.parse(sent!.init!.body as string)).toEqual({ repositories: ['app'], permissions: { metadata: 'read' } });
    const refused = (async () => new Response('{}', { status: 422 })) as unknown as typeof fetch;
    await expect(installationToken('https://api.github.com', 'jwt', 42, 'app', refused)).rejects.toThrow(/HTTP 422/);
  });
});
