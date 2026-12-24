/** Simple basename glob, bounded O(pattern*name), without compiling user regex. */
export function matchesProjectGlob(name: string, pattern: string) {
  const chars = Array.from(name),
    tokens = Array.from(pattern);
  let previous = new Uint8Array(chars.length + 1);
  previous[0] = 1;
  for (const token of tokens) {
    const next = new Uint8Array(chars.length + 1);
    if (token === '*') next[0] = previous[0];
    for (let i = 1; i <= chars.length; i++)
      next[i] =
        token === '*'
          ? Number(!!previous[i] || !!next[i - 1])
          : Number(!!previous[i - 1] && (token === '?' || token === chars[i - 1]));
    previous = next;
  }
  return !!previous[chars.length];
}

export function validProjectGlob(pattern: string) {
  return (
    !/[\\[\]{}\u0000-\u001f\u007f]/.test(pattern) &&
    pattern.split('/').every((part) => part && part !== '..' && part !== '.')
  );
}

// A bare glob keeps its historical basename semantics. A slash anchors it to
// the requested directory. ** is the only wildcard that crosses directories.
export function matchesProjectPath(path: string, pattern: string) {
  const parts = path.split('/');
  if (!pattern.includes('/')) return matchesProjectGlob(parts.at(-1)!, pattern);
  let prior = new Uint8Array(parts.length + 1);
  prior[0] = 1;
  for (const part of pattern.split('/')) {
    const next = new Uint8Array(parts.length + 1);
    if (part === '**') next[0] = prior[0];
    for (let i = 1; i <= parts.length; i++)
      next[i] =
        part === '**'
          ? prior[i] || next[i - 1]
          : Number(prior[i - 1] && matchesProjectGlob(parts[i - 1], part));
    prior = next;
  }
  return !!prior[parts.length];
}
