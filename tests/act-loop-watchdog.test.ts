import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { searchProject } from '../apps/agent/sandbox.ts';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { ensureArchiveFts, searchArchiveFts } from '../apps/agent/archive-fts.ts';
import {
  actLoopCheckInterval,
  actLoopObservation,
  mixedReadStamp,
  invalidArgumentStamp,
  ActLoopWatchdog,
} from '../apps/agent/act-loop-watchdog.ts';

function filePage(offset = 0, version = 'a', args: unknown = { path: 'src/Game.gd' }) {
  return actLoopObservation(
    'read_file',
    args,
    {
      content: [{ type: 'text', text: 'observed scene bytes' }],
      details: {
        inspection: {
          path: 'src/Game.gd',
          fileSha256: version.repeat(64),
          offset,
          end: offset + 10,
          totalChars: 500,
        },
      },
    },
    false,
  );
}

test('only identical all-invalid model turns count towards the early validation stop', () => {
  const loop = new ActLoopWatchdog();
  const stamp = (args: object) => invalidArgumentStamp('read_file', args, [{
    type: 'text', text: 'Validation failed for tool "read_file":\n  - offset: must be >= 0\nReceived arguments:\n' +
      JSON.stringify(args),
  }])!;
  const a = stamp({ path: 'a', offset: -1 });
  const b = stamp({ offset: -1, path: 'a' });
  assert.equal(a.sha256, b.sha256);
  assert.equal(invalidArgumentStamp('read_file', {}, [{ type: 'text', text: 'permission denied' }]), undefined);
  assert.equal(loop.finishTurn([a, a, a]), undefined);
  assert.match(loop.advice, /参数校验失败/);
  assert.equal(loop.finishTurn([a]), undefined);
  assert.equal(loop.finishTurn([stamp({ path: 'b', offset: -1 })]), undefined);
  assert.equal(loop.finishTurn([a, filePage()]), undefined);
  assert.equal(loop.advice, '');
  assert.equal(loop.finishTurn([a]), undefined);
  assert.equal(loop.finishTurn([b]), undefined);
  assert.equal(loop.finishTurn([a])?.cause, 'invalid-arguments');
});

test('changing table filters on the same page is new work', () => {
  const loop = new ActLoopWatchdog(6);
  for (let i = 0; i < 6; i++) {
    const page = filePage(0, 'a', { check: { equals: ['group=' + i] } });
    assert.notEqual(loop.finishTurn([page])?.decision, 'stop');
  }
});

test('12 and 30 are not ceilings for genuinely new source pages', () => {
  const watchdog = new ActLoopWatchdog(actLoopCheckInterval());
  for (let turn = 1; turn <= 1200; turn++) {
    const result = watchdog.finishTurn([filePage(turn * 5)]);
    if (turn % 30 === 0) {
      assert.equal(result?.decision, 'continue');
      assert.equal(result.turn, turn);
      assert.equal(result.consecutiveRepeatedTurns, 0);
    } else assert.equal(result, undefined);
  }
});

test('repeating the same two observations in a cycle is stopped only at a checkpoint', () => {
  const watchdog = new ActLoopWatchdog(30);
  for (let turn = 1; turn < 30; turn++)
    assert.equal(watchdog.finishTurn([filePage((turn % 2) * 10)]), undefined);
  const result = watchdog.finishTurn([filePage()]);
  assert.deepEqual(result, {
    turn: 30,
    interval: 30,
    decision: 'stop',
    consecutiveRepeatedTurns: 28,
    requiredRepeatedTurns: 10,
    repeatedTools: ['read_file'],
  });
});

test('changed source, unclassified effects, and a natural final reply break the streak', () => {
  const waiting = actLoopObservation(
    'get_media_job',
    { jobId: 'old' },
    { content: [{ type: 'text', text: 'running' }] },
    false,
  );
  assert.equal(waiting, undefined);
  for (const last of [[filePage(0, 'b')], [filePage(), waiting], []]) {
    const watchdog = new ActLoopWatchdog(30);
    for (let turn = 1; turn < 30; turn++) watchdog.finishTurn([filePage()]);
    const result = watchdog.finishTurn(last);
    assert.equal(result?.decision, 'continue');
    assert.equal(result.consecutiveRepeatedTurns, 0);
  }
});

test('a write and rollback cannot turn the first new verification into a repeated observation', () => {
  const watchdog = new ActLoopWatchdog(6);
  const write = actLoopObservation('edit_file', {}, { content: [{ type: 'text', text: 'ok' }] }, false);
  watchdog.finishTurn([filePage()]);
  watchdog.finishTurn([write]);
  watchdog.finishTurn([write, filePage()]);
  watchdog.finishTurn([filePage()]);
  watchdog.finishTurn([filePage()]);
  const result = watchdog.finishTurn([filePage()]);
  assert.equal(result?.decision, 'continue');
  assert.equal(result.consecutiveRepeatedTurns, 2);
});

test('mixed reads detect identical MCP / desktop receipts, while changing views, polls and writes stay live', () => {
  const result = { content: [{ type: 'text', text: 'same' }] };
  const probes = [
    (i: number) => mixedReadStamp('mcp_lookup', { id: 2 }, {content:[String(i)]}, false, {readOnlyMcp:true}),
    (i: number) => mixedReadStamp('browser_observe', {},result,false,{viewDigest:String(i)}),
    (i: number) => mixedReadStamp('computer_observe', {},result,false,{viewDigest:String(i)}),
    (i: number) => mixedReadStamp('edit_file', {i},{...result,details:{notExecuted:true}},true),
  ];
  for (const probe of probes) {
    const repeated = new ActLoopWatchdog(6), active = new ActLoopWatchdog(6), poll = new ActLoopWatchdog(6);
    for (let i=0;i<6;i++) {
      const check = repeated.finishTurn([filePage(),probe(0)]);
      if (i === 5) assert.equal(check?.decision,'stop');
      assert.notEqual(active.finishTurn([filePage(),probe(i)])?.decision,'stop');
      if (probe(0)?.live) assert.notEqual(poll.finishTurn([probe(0)])?.decision,'stop');
    }
  }
  const unknown = new ActLoopWatchdog(6);
  for (let i=0;i<12;i++)
    assert.notEqual(unknown.finishTurn([filePage(),mixedReadStamp('mcp_write',{},result,false)])?.decision,'stop');
  assert.match(unknown.advice,/混合工具/);
  unknown.resetEvidence();
  assert.equal(unknown.advice,'');
});

test('the configurable interval measures completed turns, not calls within a batch', () => {
  const interval = actLoopCheckInterval('6');
  assert.equal(interval, 6);
  assert.throws(() => actLoopCheckInterval('30.5'), /LIGHTMAO_ACT_LOOP_CHECK_INTERVAL/);
  assert.throws(() => actLoopCheckInterval('0'), /LIGHTMAO_ACT_LOOP_CHECK_INTERVAL/);
  const watchdog = new ActLoopWatchdog(interval);
  for (let i = 0; i < 5; i++)
    assert.equal(watchdog.finishTurn([filePage(), filePage()]), undefined);
  assert.equal(watchdog.finishTurn([filePage()])?.decision, 'stop');
});

test('archive wrappers and page parameters do not turn identical native bytes into progress', () => {
  const archive = (ref: string, hash: string) =>
    actLoopObservation(
      'read_tool_result',
      { ref, view: 'result', limit: 1000 },
      {
        content: [{ type: 'text', text: `new envelope ${ref}` }],
        details: {
          inspection: { origin: 'tool-archive', fileSha256: hash.repeat(64), offset: 0, end: 10 },
        },
      },
      false,
    );
  assert.deepEqual(archive('first', 'a'), archive('second', 'a'));
  assert.notDeepEqual(archive('first', 'a'), archive('second', 'b'));
  assert.deepEqual(filePage(0), filePage(0, 'a', { path: './src/Game.gd', limit: 100 }));
  assert.notDeepEqual(filePage(0), filePage(10));
});

test('read failures repeat on identical evidence while arbitrary tool failures are unknown', () => {
  const failedRead = (path: string) =>
    actLoopObservation(
      'list_files',
      { path },
      { content: [{ type: 'text', text: 'directory missing' }] },
      true,
    );
  assert.deepEqual(failedRead('lost'), failedRead('lost'));
  assert.notDeepEqual(failedRead('lost'), failedRead('other'));
  assert.equal(
    actLoopObservation(
      'edit_file',
      {},
      { content: [{ type: 'text', text: 'outcome unknown' }] },
      true,
    ),
    undefined,
  );
});

test('memory and archive reads cannot hide a repeated read cycle and real page changes break it', () => {
  for (const name of ['project_memory', 'search_archive', 'search_tool_result',
    'read_progress', 'read_game_version', 'read_subagent_memory', 'discover_capabilities']) {
    const read = (offset = 0, revision = 1) => actLoopObservation(
      name,
      { query: 'cache', offset },
      { content: [{ type: 'text', text: JSON.stringify({ id: 'rule', revision }) }] },
      false,
    );
    for (const mixed of [true, false]) {
      const wd = new ActLoopWatchdog(6);
      const fixed = mixed ? [filePage()] : [];
      for (let i = 1; i < 6; i++) wd.finishTurn([...fixed, read()]);
      assert.equal(wd.finishTurn([...fixed, read()])?.decision, 'stop');
      for (let i = 1; i < 6; i++) wd.finishTurn([...fixed, read(i)]);
      assert.equal(wd.finishTurn([...fixed, read(0, 2)])?.consecutiveRepeatedTurns, 0);
    }
  }
});

test('live archive searches cannot recursively match their own receipts or mask mixed reads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-watchdog-'));
  const store = new Store(join(dir, 'archive.sqlite'));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  ensureArchiveFts(store.db);
  const archive = new ToolContextArchive(store);
  const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
  const tool = archive.archiveSearcher(scope, new Set([scope.runId]));
  const wd = new ActLoopWatchdog(6);
  const args = { query: 'cache' };
  const result = { content: [{ type: 'text' as const, text: 'cache version 1' }], details: {} };
  for (let turn = 1; turn <= 6; turn++) {
    const memory = { id: 'memory-' + turn, name: 'project_memory', arguments: args };
    const search = { id: 'query-' + turn, name: 'search_archive', arguments: args };
    const at = new Date().toISOString();
    archive.save(scope, memory, result, false, at);
    archive.begin(scope, search, at);
    const page = await tool.execute(search.id, args);
    const hits = JSON.parse((page.content[0] as { text: string }).text).matches;
    assert.equal(hits.length, turn);
    assert(hits.every((hit: { name: string }) => hit.name === 'project_memory'));
    archive.save(scope, search, page, false, at);
    const checkpoint = wd.finishTurn([
      actLoopObservation(memory.name, args, result, false),
      actLoopObservation(search.name, args, page, false),
    ]);
    if (turn === 6) assert.equal(checkpoint?.decision, 'stop');
  }
  assert(searchArchiveFts(store.db, { owner: scope.ownerId, query: 'cache' })
    .matches.some(match => match.name === 'search_archive'), 'original receipts remain auditable');
  const page = await tool.execute('first', { ...args, limit: 1 });
  const cursor = JSON.parse((page.content[0] as { text: string }).text).nextCursor;
  assert(cursor);
  const next = await tool.execute('next', { ...args, limit: 1, cursor });
  assert.notDeepEqual(
    actLoopObservation('search_archive', { ...args, limit: 1 }, page, false),
    actLoopObservation('search_archive', { ...args, limit: 1, cursor }, next, false),
  );
});

test('ranges entirely inside the union of prior reads do not evade loop checks by shifting offsets', () => {
  const loop = new ActLoopWatchdog(6);
  loop.finishTurn([filePage(0), filePage(10)]);
  for (let offset = 1; offset <= 4; offset++) loop.finishTurn([filePage(offset)]);
  assert.match(loop.advice, /未得到新范围/);
  assert.equal(loop.finishTurn([filePage(5)])?.decision, 'stop');
  loop.finishTurn([filePage(11)]);
  assert.equal(loop.advice, '');
  loop.finishTurn([undefined]);
  loop.finishTurn([filePage(3)]);
  assert.equal(loop.advice, '');
});

test('overlapping guide reads count as repeated observations, but views and paid calls never stop a run', () => {
  const page = (offset: number, version='a') => actLoopObservation('read_web_guidance',
    {id:'accessibility',offset,limit:10}, {content:[{type:'text',text:JSON.stringify({
      source:{protocol:'lightmao-modern-web-guidance-v1',mode:'official-offline-cli',
        grantsPermissions:false,manifestSha256:'b'.repeat(64)},
      id:'accessibility',offset,totalChars:100,nextOffset:offset+10,sha256:version.repeat(64),text:'0123456789'
    })}]},false);
  const loop = new ActLoopWatchdog(6);
  loop.finishTurn([page(0),page(10)]);
  for (let n=1;n<=4;n++) loop.finishTurn([page(n)]);
  assert.match(loop.advice,/nextGap/);
  assert.equal(loop.finishTurn([page(5)])?.decision,'stop');
  loop.finishTurn([page(5,'b')]);
  assert.equal(loop.advice,'');
  for (const name of ['browser_observe','computer_observe','computer_wait','analyze_attachment','get_perception_result'])
    assert.equal(actLoopObservation(name,{}, {content:[{type:'text',text:'{}'}],details:{attachment:true}},false),undefined);
});

test('mixed read/search churn stops even with new keywords, while novel hits and continuations remain progress', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-act-search-'));
  try {
    const path = 'index.html';
    await writeFile(join(dir, path), Array.from({ length: 80 }, (_, i) =>
      'line-' + String(i).padStart(3, '0') + ' token').join('\n'));
    const search = async (query: string, cursor?: unknown) => {
      const args = { path, query, cursor };
      const page = await searchProject(dir, args);
      const stamp = actLoopObservation('search_project', args, {
        content: [{ type: 'text', text: JSON.stringify(page) }], details: { projectSearch: true },
      }, false);
      return { stamp, page };
    };
    const mixed = new ActLoopWatchdog(), research = new ActLoopWatchdog(30, false);
    const novel = new ActLoopWatchdog(), covered = new ActLoopWatchdog();
    const first = await search('line-');
    assert(first.stamp?.search?.hits.length);
    assert(first.page.next);
    assert.equal((await search('line-', first.page.next)).stamp?.search, undefined);
    const whole = actLoopObservation('read_file', { path }, {
      content: [], details: { inspection: { path, fileSha256: first.page.matches[0].fileSha256,
        offset: 0, end: first.page.matches[0].totalChars } },
    }, false);
    for (let turn = 1; turn <= 30; turn++) {
      const miss = (await search('absent-' + turn)).stamp;
      const hit = (await search('line-' + String(turn).padStart(3, '0'))).stamp;
      assert.equal(miss?.search?.hits.length, 0);
      const repeated = mixed.finishTurn([turn % 3 ? filePage((turn % 9) * 10) : miss]);
      const known = covered.finishTurn([turn === 1 ? whole : hit]);
      assert.notEqual(novel.finishTurn([hit])?.decision, 'stop');
      assert.notEqual(research.finishTurn([miss])?.decision, 'stop');
      if (turn === 20) assert.match(mixed.advice, /停止换词/);
      if (turn === 30) {
        assert.equal(repeated?.decision, 'stop');
        assert.equal(known?.decision, 'stop');
      }
    }
    const reset = new ActLoopWatchdog(6);
    for (let turn = 0; turn < 5; turn++) reset.finishTurn([first.stamp]);
    reset.resetEvidence();
    assert.equal(reset.finishTurn([first.stamp])?.consecutiveRepeatedTurns, 0);
    const uncertain = new ActLoopWatchdog(6);
    for (let turn = 0; turn < 5; turn++) uncertain.finishTurn([first.stamp]);
    assert.equal(uncertain.finishTurn([undefined, first.stamp])?.decision, 'continue');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('versioned scan obstacles stop keyword churn without treating a changed file as repeated',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'lm-stall-'));
  try{
    const path='oversize.ts';
    await writeFile(join(dir,path),Buffer.alloc(1024*1024+1,65));
    const guard=new ActLoopWatchdog(6), research=new ActLoopWatchdog(6,false);
    const next=async(i:number)=>{
      const args={path,flags:'i',query:'keyword'+i};
      const page=await searchProject(dir,args);
      const stamp=actLoopObservation('search_project',args,{content:[{type:'text',text:JSON.stringify(page)}],details:{projectSearch:true}},false);
      assert.notEqual(research.finishTurn([stamp])?.decision,'stop');
      return guard.finishTurn([stamp]);
    };
    for(let i=1;i<=5;i++){
      await next(i);
      if(i===3)assert.match(guard.advice,/停止换词/);
    }
    assert.equal((await next(6))?.decision,'stop');
    await writeFile(join(dir,path),'readable');
    await next(7);
    assert.equal(guard.advice,'');
  }finally{await rm(dir,{recursive:true,force:true});}
});
