import { describe, expect, it } from 'vitest';
import { allowList } from '../lib/config';
import { LAMBDA_ENV_LIMIT, assetHash, bigAllowList, bundledAllowList, envSizes, resources, synth } from './helpers';

describe('Lambda environment size', () => {
  const s = synth((c) => {
    c.orgs[0].allow = bigAllowList(c.orgs[0].name);
  });

  it('is under the 4096 bytes Lambda allows, with a large allow list', () => {
    const sizes = envSizes(s.json);
    expect(Object.keys(sizes).length).toBeGreaterThan(3);
    for (const [id, bytes] of Object.entries(sizes)) {
      const where = `${id} environment is ${bytes} bytes (limit ${LAMBDA_ENV_LIMIT})`;
      expect(bytes < LAMBDA_ENV_LIMIT, where).toBe(true);
    }
  });

  it('keeps the allow list out of the environment of both functions', () => {
    for (const [id, f] of Object.entries<any>(s.json.Resources)) {
      if (f.Type === 'AWS::Lambda::Function') expect(f.Properties.Environment?.Variables ?? {}, id).not.toHaveProperty('ALLOW_LIST');
    }
  });

  it('builds the whole allow list into the bundle of the selector and of the requeue', () => {
    const want = JSON.parse(JSON.stringify(allowList(s.config)));
    expect(Object.keys(want.acme).length).toBe(40);
    expect(bundledAllowList(s, 'ProviderSelector')).toEqual(want);
    expect(bundledAllowList(s, 'Requeue')).toEqual(want);
  });

  it('gives the same bundle for the same list and another for a changed one', () => {
    const asset = (t: typeof s) =>
      assetHash(resources(t.json, 'AWS::Lambda::Function').find(([i]) => i.startsWith('ProviderSelector'))![1]);
    const same = synth((c) => {
      c.orgs[0].allow = bigAllowList(c.orgs[0].name);
    });
    const changed = synth((c) => {
      c.orgs[0].allow = bigAllowList(c.orgs[0].name, 41);
    });
    expect(asset(same)).toBe(asset(s));
    expect(asset(changed)).not.toBe(asset(s));
  });
});
