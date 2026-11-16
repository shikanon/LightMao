import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { planGameMediaWiring } from '../apps/agent/game-media-wiring.ts';
import {
  executionFocusAllows, executionFocusEditArguments, gameMediaWiringFocus,
} from '../apps/agent/goal-execution-focus.ts';

const file = (path: string, contents: string) => ({
  path, contents, sha256: createHash('sha256').update(contents).digest('hex'),
});
const media = new Set(['art/unit.png', 'sound/hit.wav']);
const registry = file('game/assets.js', `export const sprites = { unit: 'art/unit.png' };
export const sounds = { hit: 'sound/hit.wav' };`);
const graphics = file('game/graphics.js', `function decode(input) { return input.sprites; }
export function createGraphics(canvas, settings) {
  const opts = settings || {};
  function attach(bag) { return decode(bag); }
  return opts.media ? attach(opts.media) : canvas;
}`);
const sound = file('game/sound.js', `function load(bag) { return bag.sounds; }
export function createSound(opts) { return load(opts?.assets ?? {}); }`);
const entry = file('entry.js', `import { createGraphics as paint } from './game/graphics.js';
import { createSound } from './game/sound.js';
const canvas = document.querySelector('canvas');
const display = paint(canvas);
const audio = createSound();`);

test('verified module consumers yield one bounded edit for the existing image and audio registry', async () => {
  const plan = await planGameMediaWiring(registry, [entry, graphics, sound], media);
  assert(plan);
  assert.equal(plan.path, entry.path);
  assert.equal(plan.expectedSha256, entry.sha256);
  assert.deepEqual(new Set(plan.mediaPaths), media);
  const focus = gameMediaWiringFocus({
    goalId: 'goal', sourceVersion: 'source', planRevision: 3, playtestId: 'actual', wiring: plan,
  });
  const args = executionFocusEditArguments(focus, {}) as typeof plan;
  assert(executionFocusAllows(focus, 'edit_file', args));
  assert(!executionFocusAllows(focus, 'edit_file', { ...args, newText: 'different' }));
  const updated = file(entry.path, entry.contents.replace(args.oldText, args.newText));
  assert.match(updated.contents, /import \* as gameMedia from "\.\/game\/assets\.js"/u);
  assert.match(updated.contents, /paint\(canvas, \{ media: gameMedia \}\)/u);
  assert.match(updated.contents, /createSound\(\{ assets: gameMedia \}\)/u);
  assert.equal(await planGameMediaWiring(registry, [updated, graphics, sound], media), undefined);
});

test('manual options and shadowed imports stay out of the host edit', async () => {
  const changed = file(entry.path, entry.contents.replace('paint(canvas)', 'paint(canvas, { scale: 2 })')
    .replace('const audio = createSound();', 'function audio(createSound) { return createSound(); }'));
  assert.equal(await planGameMediaWiring(registry, [changed, graphics, sound], media), undefined);
});
