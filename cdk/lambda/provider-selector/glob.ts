// The glob language of an allow entry's refs and refsExclude, over a WHOLE ref name
// (anchored at both ends):
//   *        any characters but `/` (one path segment: `v*` is not `v1/x`)
//   **       any characters, `/` included
//   [0-9]    one character of a class: letters, digits, `.`, `_` as single characters, and
//            ranges inside 0-9, a-z or A-Z (`[0-9]`, `[a-f0-9]`, `[._]`); a range never spans
//            other characters (`[.-9]` would take in `/`); no negation, no `-` as a member;
//            a class is never empty and must be closed
//   other    itself (case-sensitive)
// `v[0-9]*` is the release pattern: `v1.2.3`, not `vanilla`, `verify-x` or `ver-335`.

const CLASS = /^\[((?:[0-9]-[0-9]|[a-z]-[a-z]|[A-Z]-[A-Z]|[A-Za-z0-9._])+)\]/;

/** What is wrong with a glob, or undefined when it is well formed. */
export function globProblem(glob: string): string | undefined {
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] !== '[') continue;
    const m = CLASS.exec(glob.slice(i));
    if (!m) return `${glob}: a [ must open a class of letters, digits, ., _ and ranges inside 0-9, a-z or A-Z, such as [0-9], closed by ]`;
    for (const r of m[1].matchAll(/(.)-(.)/g)) {
      if (r[1] > r[2]) return `${glob}: the range ${r[1]}-${r[2]} is backwards`;
    }
    i += m[0].length - 1;
  }
  return undefined;
}

const esc = (p: string) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

/** The glob as a regular expression body; throws on a malformed class. */
function toRegExp(glob: string): string {
  const bad = globProblem(glob);
  if (bad) throw new Error(`glob ${bad}`);
  let out = '';
  for (let i = 0; i < glob.length; ) {
    if (glob.startsWith('**', i)) {
      out += '.*';
      i += 2;
    } else if (glob[i] === '*') {
      out += '[^/]*';
      i++;
    } else if (glob[i] === '[') {
      const m = CLASS.exec(glob.slice(i))!;
      out += `[${m[1]}]`; // the members are letters, digits, . and _ and ranges (checked above): all literal in a class
      i += m[0].length;
    } else {
      out += esc(glob[i]);
      i++;
    }
  }
  return out;
}

/** Whether the glob matches the whole value. Throws on a malformed glob (the parsers refuse those at start). */
export function globMatches(glob: string, value: string): boolean {
  return new RegExp(`^${toRegExp(glob)}$`, 's').test(value);
}
