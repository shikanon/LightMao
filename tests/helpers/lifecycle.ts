import assert from 'node:assert/strict';

// Finite transition systems. States must be JSON values with stable field order.
// A shortest path to each source is kept for implementation replay. Check every
// edge, including self-loops and transitions back into an already visited state.
export type Edge<S, A extends string = string> = {
  before: S;
  event: A;
  after: S;
  path: A[];
};
export function explore<S, A extends string = string>(
  initial: S,
  next: (state: S) => Iterable<[A, S]>,
  check: (edge: Edge<S, A>) => void,
  limit = 10000,
) {
  const queue: { state: S; path: A[] }[] = [{ state: initial, path: [] }];
  const seen = new Set([JSON.stringify(initial)]);
  const edges: Edge<S, A>[] = [];
  for (const { state, path } of queue) {
    for (const [event, after] of next(state)) {
      const edge = { before: state, event, after, path: [...path, event] };
      try {
        check(edge);
      } catch (cause) {
        throw new Error(
          'Counterexample: ' +
            edge.path.join(' → ') +
            '\n' +
            JSON.stringify({ before: state, after }) +
            '\n' +
            String(cause),
          { cause },
        );
      }
      edges.push(edge);
      const key = JSON.stringify(after);
      if (seen.has(key)) continue;
      assert.ok(seen.size < limit, 'Incomplete exploration: state budget exhausted');
      seen.add(key);
      queue.push({ state: after, path: edge.path });
    }
  }
  return { states: queue.length, edges };
}

// Single logical upload, unchanged content, one folder, no external writes.
// A remote commit and knowledge of its outcome are deliberately distinct.
type Upload = {
  status: 'new' | 'uploading' | 'unknown' | 'failed' | 'ready';
  folder: boolean;
  object: boolean;
  link: 'none' | 'folder' | 'root';
};
export type UploadAction =
  'begin' | 'deleteFolder' | 'receipt' | 'lostReceipt' | 'noWrite' | 'reconcile' | 'retry';
export function uploadGraph(fault?: 'orphan' | 'duplicate' | 'denyRetry') {
  return explore<Upload, UploadAction>(
    { status: 'new', folder: true, object: false, link: 'none' },
    function* (s) {
      const commit = (): Upload => ({
        ...s,
        status: 'ready',
        object: true,
        link: s.folder || fault === 'orphan' ? 'folder' : 'root',
      });
      if (s.status === 'new' && s.folder) yield ['begin', { ...s, status: 'uploading' }];
      if (s.folder && s.link !== 'folder') yield ['deleteFolder', { ...s, folder: false }];
      if (s.status === 'uploading') {
        yield ['receipt', commit()];
        yield ['lostReceipt', { ...s, status: 'unknown', object: true }];
        yield ['noWrite', { ...s, status: 'unknown', object: false }];
      }
      if (s.status === 'unknown')
        yield ['reconcile', s.object ? commit() : { ...s, status: 'failed' }];
      if (s.folder && ['failed', 'unknown', 'ready'].includes(s.status)) {
        const write =
          (s.status === 'failed' && fault !== 'denyRetry') ||
          (s.status === 'unknown' && fault === 'duplicate');
        yield ['retry', write ? { ...s, status: 'uploading' } : s];
      }
    },
    ({ before, event, after }) => {
      if (after.status === 'ready') {
        assert.ok(after.object && after.link !== 'none', 'successful object lost');
        assert.ok(after.link !== 'folder' || after.folder, 'dangling folder');
      }
      if (event === 'receipt' || (event === 'reconcile' && before.object))
        assert.equal(after.status, 'ready');
      if (event === 'retry')
        assert.equal(
          after.status === 'uploading',
          before.status === 'failed',
          'retry only after confirmed absence',
        );
    },
  );
}
