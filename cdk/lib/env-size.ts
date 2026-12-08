/** The most bytes Lambda allows in a function's environment variables (keys and values together). */
export const LAMBDA_ENV_LIMIT = 4096;

/** A CloudFormation intrinsic in a value is an ARN of about this many bytes once resolved. */
export const INTRINSIC_BYTES = 128;

function valueBytes(v: unknown): number {
  if (typeof v === 'string') return Buffer.byteLength(v);
  const join = (v as any)?.['Fn::Join'];
  if (join) return (join[1] as unknown[]).reduce<number>((n, p) => n + valueBytes(p), 0) + Math.max(0, join[1].length - 1) * Buffer.byteLength(join[0]);
  return INTRINSIC_BYTES;
}

/** The size of an environment as Lambda measures it: the bytes of every key and value. Resolved values (strings, Fn::Join, other intrinsics). */
export function lambdaEnvBytes(vars: Record<string, unknown>): number {
  return Object.entries(vars).reduce((n, [k, v]) => n + Buffer.byteLength(k) + valueBytes(v), 0);
}
