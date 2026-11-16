import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';

const [output, ...logs] = process.argv.slice(2);
assert(output && logs.length === 2);
const entries: Array<{ runtime: string; scenario: string; directory: string }> = [];
for (const path of logs) {
  const runtime = /-dist-/.test(path) ? 'dist' : 'source';
  const text = await readFile(path, 'utf8');
  assert(/ℹ fail 0/u.test(text) && /ℹ cancelled 0/u.test(text) && /ℹ pass 34/u.test(text),
    'A complete native matrix must pass before indexing');
  let scenario: string | undefined;
  for (const line of text.split('\n')) {
    const match = line.match(/^✔ actual (?:isolated continuation and contract migration|source dependencies fence local contract migration|migration arbitration and final authority boundary|HTML CSS Godot source migration): ([a-z-]+) \(/u);
    if (match) scenario = match[1];
    if (line.startsWith('✔ historical compatibility cannot authorize unobserved executable Main changes'))
      scenario = 'unobserved-main-source';
    const capture = line.match(/Migration boundary capture: (\/private\/tmp\/lm-contract-migration-[a-zA-Z0-9]+)/u);
    if (capture) {
      assert(scenario); entries.push({ runtime, scenario, directory: capture[1] }); scenario = undefined;
    }
  }
}
assert.equal(entries.length, 66);
assert.equal(new Set(entries.map(v => v.runtime + ':' + v.scenario)).size, 66);
await writeFile(output, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify({ captures: entries.length, output }));
