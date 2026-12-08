import { describe, expect, it } from 'vitest';
import { allowList } from '../lib/config';
import { LAMBDA_ENV_LIMIT, Synth, assetHash, bigAllowList, bundledAllowList, envSizes, fourOrgs, resources, synth } from './helpers';

const fn = (t: Synth, construct: string) => resources(t.json, 'AWS::Lambda::Function').find(([i]) => i.startsWith(construct))![1];

/** Every function's environment must stay under what Lambda allows; the failure names the function and its size. */
function expectUnderLimit(t: Synth): void {
  const sizes = envSizes(t.json);
  expect(Object.keys(sizes).length).toBeGreaterThan(3);
  for (const [id, bytes] of Object.entries(sizes)) {
    expect(bytes < LAMBDA_ENV_LIMIT, `${id} environment is ${bytes} bytes (limit ${LAMBDA_ENV_LIMIT})`).toBe(true);
  }
}

describe('Lambda environment size', () => {
  const large = synth((c) => {
    c.orgs[0].allow = bigAllowList(c.orgs[0].name);
  });
  const four = synth(fourOrgs);

  it('is under the 4096 bytes Lambda allows, with a large allow list', () => expectUnderLimit(large));

  it('is under the 4096 bytes Lambda allows, with four organisations and a large allow list', () => {
    expect(four.config.orgs).toHaveLength(4);
    expectUnderLimit(four);
  });

  it('keeps the allow list out of the requeue environment, and out of the selector\'s when it would not fit', () => {
    for (const t of [large, four]) {
      expect(fn(t, 'Requeue').Properties.Environment.Variables).not.toHaveProperty('ALLOW_LIST');
      expect(fn(t, 'ProviderSelector').Properties.Environment.Variables).not.toHaveProperty('ALLOW_LIST');
    }
  });

  it('marks both functions as expecting a list, so a missing one fails closed', () => {
    for (const t of [large, four]) {
      for (const c of ['ProviderSelector', 'Requeue']) expect(fn(t, c).Properties.Environment.Variables.ALLOW_LIST_EXPECTED, c).toBe('1');
    }
  });

  it('keeps the selector\'s transitional copy of a list that fits, equal to the built-in one', () => {
    const t = synth((c) => {
      c.orgs[0].allow = bigAllowList(c.orgs[0].name, 12);
    });
    const copy = fn(t, 'ProviderSelector').Properties.Environment.Variables.ALLOW_LIST;
    expect(JSON.parse(copy)).toEqual(bundledAllowList(t, 'ProviderSelector'));
    expectUnderLimit(t);
  });

  it('builds the whole allow list into the bundle of the selector and of the requeue', () => {
    for (const t of [large, four]) {
      const want = JSON.parse(JSON.stringify(allowList(t.config)));
      expect(Object.keys(want.acme).length).toBe(40);
      expect(bundledAllowList(t, 'ProviderSelector')).toEqual(want);
      expect(bundledAllowList(t, 'Requeue')).toEqual(want);
    }
  });

  it('gives the same bundles for the same list and other ones for a changed list', () => {
    const same = synth((c) => {
      c.orgs[0].allow = bigAllowList(c.orgs[0].name);
    });
    const changed = synth((c) => {
      c.orgs[0].allow = bigAllowList(c.orgs[0].name, 41);
    });
    for (const c of ['ProviderSelector', 'Requeue']) {
      expect(assetHash(fn(same, c)), c).toBe(assetHash(fn(large, c)));
      expect(assetHash(fn(changed, c)), c).not.toBe(assetHash(fn(large, c)));
    }
  });
});
