import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { families } from './tasks.mjs';

// Emit only synthetic task ids and measurements. Reject unmetered/partial pairs.
const files = process.argv.slice(2);
assert(files.length, 'supply paths to paired report.json files');
const results = [];
for (const path of files) {
  const { model, rows, failureMode, spent } = JSON.parse(readFileSync(path, 'utf8'));
  assert.match(model, /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/);
  assert(['risk', 'compact'].includes(failureMode));
  assert.equal(rows.length, families.length);
  assert.equal(
    spent,
    rows.reduce((n, r) => n + r.control.tokens + r.hint.tokens, 0),
  );
  for (const [i, { control: c, hint: h, index, domain, missing, cost }] of rows.entries()) {
    assert.equal(index, i);
    assert.equal(domain, families[i].domain);
    assert.equal(missing, i % 2 === 0 ? 'source-a.txt' : 'source-b.txt');
    for (const side of [c, h]) {
      assert(Number.isSafeInteger(side.tokens) && side.tokens > 0);
      assert(Number.isInteger(side.tools) && side.tools >= 0 && side.tools <= 2);
      assert(typeof side.ok === 'boolean' && typeof side.repeated === 'boolean');
    }
    assert.equal(cost.controlRun, 'control');
    assert.equal(cost.toolsSaved, c.tools - h.tools);
    assert.equal(cost.tokensSaved, c.tokens - h.tokens);
    assert(typeof cost.possibleAvoidance === 'boolean');
    if (cost.possibleAvoidance) assert(c.repeated && !h.repeated && h.tools > 0);
    results.push({
      model,
      mode: failureMode,
      family: index,
      domain,
      missing,
      controlPass: +c.ok,
      hintPass: +h.ok,
      controlRepeat: +c.repeated,
      hintRepeat: +h.repeated,
      controlReads: c.tools,
      hintReads: h.tools,
      controlTokens: c.tokens,
      hintTokens: h.tokens,
      toolsSaved: cost.toolsSaved,
      tokensSaved: cost.tokensSaved,
      noRepeatAfterHint: +cost.possibleAvoidance,
      noRepeatAndCorrect: +(cost.possibleAvoidance && h.ok),
    });
  }
}
console.log(Object.keys(results[0]).join(','));
for (const row of results) console.log(Object.values(row).join(','));
