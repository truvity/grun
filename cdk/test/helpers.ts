import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { parse } from 'yaml';
import { GrunConfig, resolveCaFile, stackName, validate } from '../lib/config';
import { GrunStack } from '../lib/stack';

export const EXAMPLE = path.join(__dirname, '..', 'config', 'example.yaml');

export function exampleConfig(): GrunConfig {
  return parse(fs.readFileSync(EXAMPLE, 'utf8')) as GrunConfig;
}

export interface Synth {
  app: App;
  config: GrunConfig;
  stack: GrunStack;
  template: Template;
  json: any;
}

/** Synthesises the example configuration, optionally changed first. */
export function synth(mutate?: (c: GrunConfig) => void): Synth {
  const raw = exampleConfig();
  mutate?.(raw);
  const config = validate(JSON.parse(JSON.stringify(raw)));
  const ca = config.runnerImage.extraCertificates;
  const caFile = ca ? resolveCaFile(ca, EXAMPLE) : undefined;
  // The same feature flags as `cdk synth` (cdk.json), so tests see what deploys.
  const cdkJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'cdk.json'), 'utf8'));
  const app = new App({ context: cdkJson.context });
  const stack = new GrunStack(app, stackName(config), { config, caFile, env: { region: config.region } });
  const template = Template.fromStack(stack);
  return { app, config, stack, template, json: template.toJSON() };
}

/** All resources of a type as [logicalId, resource]. */
export function resources(json: any, type: string): [string, any][] {
  return Object.entries<any>(json.Resources).filter(([, r]) => r.Type === type);
}

/** A state machine definition as one string, with references shown as <ref>. */
export function definition(machine: any): string {
  const d = machine.Properties.DefinitionString;
  if (typeof d === 'string') return d;
  return (d['Fn::Join'][1] as unknown[]).map((p) => (typeof p === 'string' ? p : '<ref>')).join('');
}

/** Lambda counts the bytes of every key and value; a CloudFormation intrinsic is an ARN of this many bytes once resolved. */
const INTRINSIC_BYTES = 128;
export const LAMBDA_ENV_LIMIT = 4096;

function valueBytes(v: unknown): number {
  if (typeof v === 'string') return Buffer.byteLength(v);
  const join = (v as any)?.['Fn::Join'];
  if (join) return (join[1] as unknown[]).reduce<number>((n, p) => n + valueBytes(p), 0) + Math.max(0, join[1].length - 1) * Buffer.byteLength(join[0]);
  return INTRINSIC_BYTES;
}

/** The environment size of every Lambda of the template, as Lambda measures it, by logical id. */
export function envSizes(json: any): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, f] of resources(json, 'AWS::Lambda::Function')) {
    const vars: Record<string, unknown> = f.Properties.Environment?.Variables ?? {};
    out[id] = Object.entries(vars).reduce((n, [k, v]) => n + Buffer.byteLength(k) + valueBytes(v), 0);
  }
  return out;
}

/** An allow list as large as a real one grows: many repositories, patterns, exclusions and ref types. */
export function bigAllowList(org: string, entries = 40): NonNullable<GrunConfig['orgs'][number]['allow']> {
  const list: NonNullable<GrunConfig['orgs'][number]['allow']> = [];
  for (let i = 0; i < entries; i++) {
    const repository = `${org}/service-${String(i).padStart(2, '0')}-with-a-long-name`;
    list.push(
      i % 3 === 0
        ? { repository, workflows: ['Release', 'Publish images'], refs: ['v[0-9]*', 'release/*'], refsExclude: ['v*-*'], refTypes: ['tag'] }
        : i % 3 === 1
          ? { repository, workflows: ['Release'], refs: ['v[0-9]*'], refTypes: ['tag', 'branch'] }
          : { repository },
    );
  }
  return list;
}


/** The hash of a function's code asset, which names its directory in the cloud assembly. */
export function assetHash(fn: any): string {
  return (fn.Properties.Code.S3Key as string).replace(/\.zip$/, '');
}

/**
 * The allow list the Lambda of this construct (`ProviderSelector`, `Requeue`) reads from its
 * synthesised bundle, or undefined when it has none: the bundle's own `loadConfig`, run in a
 * fresh node process, so it is what the deployed code would see (the plain ALLOW_LIST
 * variable is not set there).
 */
export function bundledAllowList(t: Synth, construct: 'ProviderSelector' | 'Requeue'): unknown {
  const [, f] = resources(t.json, 'AWS::Lambda::Function').find(([i]) => i.startsWith(construct))!;
  const dir = path.join(t.app.synth().directory, `asset.${assetHash(f)}`);
  const env: Record<string, string> =
    construct === 'Requeue'
      ? { TARGETS: '[{"org":"x"}]', CLUSTER_ARN: 'c' }
      : { CLUSTER_ARN: 'c', MAX_CONCURRENT_TASKS: '1', ON_EXCEED: 'skip', SHAPE_LABELS: 'a', STACK_NAME: 's' };
  const out = execFileSync(
    process.execPath,
    ['-e', 'const c = require(process.argv[1]).loadConfig(JSON.parse(process.argv[2])); process.stdout.write(JSON.stringify(c.allow ?? null))', path.join(dir, 'index.js'), JSON.stringify(env)],
    // The AWS SDK is external to the bundle (the Lambda runtime provides it); here it comes from node_modules.
    { env: { PATH: process.env.PATH ?? '', NODE_PATH: path.join(__dirname, '..', 'node_modules') }, encoding: 'utf8' },
  );
  const allow = JSON.parse(out);
  return allow ?? undefined;
}
