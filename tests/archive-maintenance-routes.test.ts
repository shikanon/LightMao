import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { Store } from '../packages/shared/store.ts';
import { grantMemoryProject, memoryTempDir } from './project-memory-fixture.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { projectMemoryRoutes } from '../apps/agent/project-memory-routes.ts';
import { archiveMaintenanceRoutes } from '../apps/agent/archive-maintenance-routes.ts';

const OWNER = 'route-owner';
const PROJECT = 'proj-route';
const SESSION = 'sess-route';

async function setup() {
  const dir = await mkdtemp(join(memoryTempDir(), 'lm-routes-'));
  const db = new Store(join(dir, 'local.sqlite'));
  const root = join(dir, 'project');
  await mkdir(root, { recursive: true });
  await grantMemoryProject(db, OWNER, PROJECT, root);
  const mem = new ProjectMemoryFiles(db, root);
  db.put('session', OWNER, {
    id: SESSION,
    projectId: PROJECT,
    messages: [{ id: 'm1', role: 'user', text: 'we switched to 472 after profiling' }],
  });
  await mem.sync(OWNER, PROJECT);
  return { dir, db, root, mem };
}

function buildApp(db: Store, root: string, dreamComplete?: unknown) {
  const app = Fastify();
  app.setErrorHandler((rawError, _req, reply) => {
    const error = rawError as Error & { statusCode?: number; code?: string };
    if (rawError instanceof ZodError) reply.code(400).send({ error: rawError.message });
    else reply.code(error.statusCode || 500).send({ error: error.message, ...(error.code ? { code: error.code } : {}) });
  });
  projectMemoryRoutes(
    app,
    db,
    async () => ({ owner: OWNER, root }),
    dreamComplete ? { dreamComplete: dreamComplete as never } : {},
  );
  archiveMaintenanceRoutes(app, db, () => OWNER);
  return app;
}

test('dream-llm route produces candidates and decide applies them', async () => {
  const f = await setup();
  try {
    // Seed an approved sourced note through the service.
    const { writeFile } = await import('node:fs/promises');
    const note = `---\ntitle: Engine\ncategory: decisions\nstatus: draft\nsource: ${JSON.stringify({
      kind: 'message', sessionId: SESSION, ref: 'm1', quote: 'we switched to 472 after profiling',
    })}\n---\n\nUse 441.\n`;
    await mkdir(join(f.root, 'memory', 'decisions'), { recursive: true });
    await writeFile(join(f.root, 'memory', 'decisions', 'engine.md'), note);
    const mem = new ProjectMemoryFiles(f.db, f.root);
    let view = (await mem.list(OWNER, PROJECT))[0];
    await mem.review(OWNER, PROJECT, view.id, 1, 'approved');

    const complete = async () => ({
      text: JSON.stringify({
        candidates: [{
          proposedText: 'Use 472 now.',
          evidenceQuote: 'we switched to 472 after profiling',
          reason: 'source says so',
        }],
      }),
      model: 'route-model',
    });
    const app = buildApp(f.db, f.root, async () => complete);
    const gen = await app.inject({
      method: 'POST',
      url: `/local/projects/${PROJECT}/memory/dream-llm`,
      payload: {},
    });
    assert.equal(gen.statusCode, 200, gen.body);
    assert.equal(JSON.parse(gen.body).candidates, 1);

    const list = await app.inject({
      method: 'GET',
      url: `/local/projects/${PROJECT}/memory/dream-candidates?status=pending`,
    });
    assert.equal(list.statusCode, 200);
    const candidate = JSON.parse(list.body)[0];
    assert.equal(candidate.model, 'route-model');

    const decide = await app.inject({
      method: 'POST',
      url: `/local/projects/${PROJECT}/memory/dream-candidates/${candidate.id}/decide`,
      payload: { decision: 'approved' },
    });
    assert.equal(decide.statusCode, 200, decide.body);
    assert.equal(JSON.parse(decide.body).status, 'approved');
    await app.close();
  } finally {
    f.db.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});

test('dream-llm returns 503 when no model caller is configured', async () => {
  const f = await setup();
  try {
    const app = buildApp(f.db, f.root);
    const res = await app.inject({
      method: 'POST',
      url: `/local/projects/${PROJECT}/memory/dream-llm`,
      payload: {},
    });
    assert.equal(res.statusCode, 503);
    assert.equal(JSON.parse(res.body).code, 'DREAM_MODEL_UNAVAILABLE');
    await app.close();
  } finally {
    f.db.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});

test('maintenance retention apply requires explicit confirm and reports', async () => {
  const f = await setup();
  try {
    f.db.put('tool-detail', OWNER, {
      id: 'old1', ownerId: OWNER, projectId: PROJECT, sessionId: 's', runId: 'r',
      name: 'read', at: '2020-01-01T00:00:00.000Z', sha256: 'h', version: 1,
    });
    f.db.put('tool-payload', OWNER, { id: 'old1', text: 'ancient payload body' });
    const app = buildApp(f.db, f.root);

    const cfgRes = await app.inject({ method: 'GET', url: '/local/maintenance/archive/retention' });
    assert.equal(cfgRes.statusCode, 200);
    const cfg = JSON.parse(cfgRes.body);
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.archivedSessionHours, 24);

    await app.inject({
      method: 'PUT', url: '/local/maintenance/archive/retention',
      payload: { payloadDays: 30, minAgeDays: 1 },
    });
    const preview = await app.inject({
      method: 'POST', url: '/local/maintenance/archive/retention/preview', payload: {},
    });
    assert.equal(preview.statusCode, 200);
    assert.equal(JSON.parse(preview.body).payload.candidates, 1);

    // Missing confirm -> rejected by zod (400) and nothing deleted.
    const bad = await app.inject({
      method: 'POST', url: '/local/maintenance/archive/retention/apply', payload: {},
    });
    assert.equal(bad.statusCode, 400);
    assert.ok(f.db.get('tool-payload', 'old1', OWNER));

    const ok = await app.inject({
      method: 'POST', url: '/local/maintenance/archive/retention/apply', payload: { confirm: true },
    });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(JSON.parse(ok.body).deletedPayloads, 1);
    assert.equal(f.db.get('tool-payload', 'old1', OWNER), undefined);

    const reports = await app.inject({ method: 'GET', url: '/local/maintenance/archive/retention/reports' });
    assert.equal(JSON.parse(reports.body).length, 1);

    const search = await app.inject({
      method: 'GET', url: '/local/maintenance/archive/search?query=ancient',
    });
    assert.equal(search.statusCode, 200);
    await app.close();
  } finally {
    f.db.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});

test('retention PUT accepts the editable UI DTO but rejects read-only echo fields', async () => {
  const f = await setup();
  try {
    const app = buildApp(f.db, f.root);
    // The settings form posts exactly these editable fields (not the full GET
    // resource, which also carries id/owner/updatedAt).
    const ok = await app.inject({
      method: 'PUT', url: '/local/maintenance/archive/retention',
      payload: {
        enabled: true,
        archivedSessionHours: 72,
        payloadDays: 45,
        sessionDays: 400,
        minAgeDays: 7,
        purgeSessions: true,
        batchLimit: 500,
      },
    });
    assert.equal(ok.statusCode, 200, ok.body);
    const saved = JSON.parse(ok.body);
    assert.equal(saved.enabled, true);
    assert.equal(saved.archivedSessionHours, 72);
    assert.equal(saved.payloadDays, 45);
    assert.equal(saved.sessionDays, 400);
    assert.equal(saved.minAgeDays, 7);
    assert.equal(saved.purgeSessions, true);
    assert.equal(saved.batchLimit, 500);
    for (const hours of [-1, 0.01, 87601, '24', 0]) {
      const response = await app.inject({
        method: 'PUT', url: '/local/maintenance/archive/retention',
        payload: { archivedSessionHours: hours },
      });
      assert.equal(response.statusCode, hours === 0 ? 200 : 400);
      if (hours === 0) {
        assert.equal(response.json().archivedSessionHours, 0);
        assert.equal(response.json().sessionDays, 400);
      }
    }

    // Echoing the read-only GET fields back is rejected by the strict schema.
    const echo = await app.inject({
      method: 'PUT', url: '/local/maintenance/archive/retention',
      payload: { ...saved },
    });
    assert.equal(echo.statusCode, 400);
    await app.close();
  } finally {
    f.db.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});

test('fts status endpoint reports support and counts', async () => {
  const f = await setup();
  try {
    const app = buildApp(f.db, f.root);
    const res = await app.inject({ method: 'GET', url: '/local/maintenance/archive/fts' });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(typeof body.supported, 'boolean');
    assert.equal(body.payloads, 0);
    await app.close();
  } finally {
    f.db.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});

test('archive maintenance exposes scoped cursors before and after idle catch-up', async () => {
  const dir = await mkdtemp(join(memoryTempDir(), 'lm-archive-idle-'));
  const db = new Store(join(dir, 'local.sqlite'));
  const app = Fastify();
  const maintenance = archiveMaintenanceRoutes(app, db, () => OWNER);
  const archive = (id: string, sessionId: string) => {
    db.put('tool-detail', OWNER, { id, projectId: PROJECT, sessionId });
    db.put('tool-payload', OWNER, { id, text: 'archived marker' });
  };
  try {
    archive('old', SESSION);
    archive('other-session', 'hidden-session');
    await app.inject('/local/maintenance/archive/fts');
    archive('live', SESSION);

    const url = '/local/maintenance/archive/search?query=marker&limit=1&sessionId=' + SESSION;
    const first = (await app.inject(url)).json();
    assert.equal(first.engine, 'hybrid');
    assert.deepEqual(first.matches.map((m: { ref: string }) => m.ref), ['live']);
    assert.equal(first.indexLag, 1);
    assert.ok(first.nextCursor);

    maintenance.startIdleBackfill();
    let status = (await app.inject('/local/maintenance/archive/fts/rebuild-status')).json();
    for (let i = 0; i < 20 && status.running; i++) {
      await new Promise(resolve => setImmediate(resolve));
      status = (await app.inject('/local/maintenance/archive/fts/rebuild-status')).json();
    }
    assert.equal(status.running, false);
    assert.equal(status.indexed, 3);
    assert.equal(status.error, undefined);
    const next = (await app.inject(url + '&cursor=' + first.nextCursor)).json();
    assert.equal(next.engine, 'fts5-trigram');
    assert.deepEqual(next.matches.map((m: { ref: string }) => m.ref), ['old']);
    assert.equal(next.hasMore, false);
  } finally {
    await maintenance.stop();
    await app.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
