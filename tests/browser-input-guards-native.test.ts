import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';
import { browserFailureDiagnosticSchema } from '../packages/shared/system-one.ts';

test('real publisher key/hold mutation is checked at dispatch and rejected inputs never advance command indices',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
    const root = await realpath(await mkdtemp('/tmp/lm-browser-input-guards-'));
    const cases: any[] = [];
    for (const change of [{ key: 'SPACE', holdMs: 80 }, { key: 'ENTER', holdMs: 40 },
      { key: 'SPACE', holdMs: 40.4 }]) {
      const prefix = '/' + randomBytes(24).toString('hex') + '/';
      let current = { key: 'SPACE', holdMs: 40 }, inputReports = 0, publisherAcknowledged = false;
      let acknowledge: (() => void) | undefined;
      const source = `<!doctype html><title>Live publisher guard fixture</title>
<script type="application/json" data-lightmao-playtest></script><script>
let current={key:'SPACE',holdMs:40},keys=0;const p=document.querySelector('[data-lightmao-playtest]');
function publish(){p.textContent=JSON.stringify({state:{keys},actions:[{id:'advance',label:'Advance',...current}]})}
addEventListener('keydown',e=>{if(e.isTrusted){keys++;publish();fetch('input-report')}});
setInterval(async()=>{const next=await fetch('control').then(r=>r.json());if(JSON.stringify(next)!==JSON.stringify(current)){
current=next;publish();fetch('ack?key='+next.key+'&hold='+next.holdMs)}},30);publish();</script>`;
      const server = createServer((req, res) => {
        const url = new URL(req.url!, 'http://127.0.0.1');
        if (url.pathname === prefix + 'control') res.end(JSON.stringify(current));
        else if (url.pathname === prefix + 'ack') {
          if (url.searchParams.get('key') === change.key && Number(url.searchParams.get('hold')) === change.holdMs) {
            publisherAcknowledged = true;
            acknowledge?.();
          }
          res.end('ack');
        } else if (url.pathname === prefix + 'input-report') { inputReports++; res.end('input'); }
        else res.end(source);
      });
      await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
      const driver = new BrowserDriver(join(root, 'profile-' + cases.length));
      let entry: any = { change, source, inputReports: 0 };
      try {
        const before = (await driver.init(`http://127.0.0.1:${(server.address() as any).port}${prefix}index.html`)).observation;
        assert.equal(before.actions.find(a => a.id === 'game:advance')?.holdMs, 40);
        let rejectAck!: (error: Error) => void;
        const ack = new Promise<void>((done, reject) => { acknowledge = done; rejectAck = reject; });
        current = change;
        const timer = setTimeout(() => rejectAck(Error('Live publisher update was not acknowledged')), 3000);
        try { await ack; } finally { clearTimeout(timer); }
        assert.equal(publisherAcknowledged, true);
        const failures: any[] = [];
        if (change.holdMs !== 40.4) {
          await assert.rejects(driver.act(before.id, 'game:advance'), (error: any) => {
            const failure = browserFailureDiagnosticSchema.parse(error.browserFailure); failures.push(failure);
            assert.equal(failure.stage, 'action-prepare'); assert.equal(failure.reason, 'stale-game-action');
            assert.equal(error.outcome, 'not_executed'); return true;
          });
          const refreshed = await driver.observe();
          await assert.rejects(driver.act(refreshed.id, 'game:advance', undefined,
            { operation: 'PRESS_KEY', actionId: 'game:advance', key: 'Space', holdMs: 40 }), (error: any) => {
            const failure = browserFailureDiagnosticSchema.parse(error.browserFailure); failures.push(failure);
            assert.equal(failure.reason, 'browser-replay-command-mismatch');
            assert.equal(error.outcome, 'not_executed'); return true;
          });
          assert.equal(inputReports, 0);
          const completed = await driver.act(refreshed.id, 'game:advance');
          assert.equal(completed.receipt.commandIndex, 1);
          assert.equal(completed.observation.gameState?.keys, 1);
          entry = { ...entry, before, refreshed, failures, completed };
        } else {
          const completed = await driver.act(before.id, 'game:advance', undefined,
            { operation: 'PRESS_KEY', actionId: 'game:advance', key: 'Space', holdMs: 40 });
          assert.equal(completed.receipt.commandIndex, 1);
          assert.equal(completed.receipt.command.operation, 'PRESS_KEY');
          assert.equal(completed.observation.gameState?.keys, 1);
          entry = { ...entry, before, failures, completed };
        }
        assert.equal(inputReports, 1);
        entry.inputReports = inputReports; entry.publisherAcknowledged = publisherAcknowledged; entry.passed = true;
      } finally {
        await driver.close(); server.closeAllConnections();
        await new Promise<void>(done => server.close(() => done()));
        cases.push(entry);
      }
    }
    const evidence = join(root, 'evidence.json');
    await writeFile(evidence, JSON.stringify({ protocol: 'browser-live-input-guards-v1', cases,
      paidCalls: 0, fullGoalComplete: false }, null, 2), { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({ evidence }));
  });
