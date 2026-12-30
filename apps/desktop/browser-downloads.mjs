import { randomUUID, createHash } from 'node:crypto';

// Wait durations belong to individual observations, not the export itself.
// Keep IDs through later page actions, including delayed files and popups.
// Neither URLs (which may contain temporary credentials) nor names are sent
// to the model as identity metadata.
const key = value => typeof value === 'string' && value && createHash('sha256').update(value).digest('hex');

export class DownloadBatches {
  #pages = new WeakMap();
  #waiting = new Set();
  #tracked = [];
  #source(page) {
    if (!this.#pages.has(page)) this.#pages.set(page, { id: randomUUID() });
    return this.#pages.get(page);
  }

  outstanding(page, control, link) {
    const source = this.#source(page);
    const url = key(link?.href);
    return [...this.#waiting].some(job => job.source === source.id &&
      (url ? job.url === url : !job.url && job.control === control));
  }

  start(page, expected = 0, link, control) {
    const source = this.#source(page);
    const job = {
      batch: randomUUID(), expected, received: 0, source: source.id, control,
      url: key(link?.href), name: key(link?.name),
    };
    source.recent = job;
    if (expected) {
      this.#waiting.add(job);
      this.#tracked.push(job);
    }
    return job.batch;
  }

  pending() {
    return this.#waiting.size > 0;
  }

  started(page, opener) {
    return !!(this.#pages.get(page)?.recent || this.#pages.get(opener)?.recent);
  }

  status() {
    return this.#tracked.map(({ batch, expected, received }) => ({
      batch, expected, missing: Math.max(0, expected - received), expired: false,
    }));
  }

  // Chromium does not expose a click ID for a script-generated blob. Prefer an
  // exact URL (including redirects), then a declared file name. Never let one
  // ambiguous download silently complete whichever export was requested first.
  receive(page, urls, filename, opener) {
    const source = this.#source(page);
    const parent = opener && this.#source(opener);
    const waiting = [...this.#waiting].filter(job =>
      job.source === source.id || job.source === parent?.id);
    const keys = new Set(urls.filter(Boolean).map(key));
    const name = key(filename);
    const exact = waiting.filter(job => job.url && keys.has(job.url));
    const recent = source.recent;
    // A later direct link has its own identity even if an earlier asynchronous
    // export is still generating on the same page.
    if (!exact.length && recent?.url && keys.has(recent.url))
      return { batch: recent.batch };
    const candidates = exact.length ? exact : waiting;
    const named = candidates.filter(job => job.name && job.name === name);
    const matches = named.length ? named : candidates;
    if (matches.length > 1)
      return { batch: randomUUID(), candidateBatches: matches.map(job => job.batch) };
    const job = matches[0];
    if (job) {
      if (++job.received >= job.expected) this.#waiting.delete(job);
      return { batch: job.batch };
    }
    return { batch: (source.recent ?? parent?.recent)?.batch ?? randomUUID() };
  }
}
