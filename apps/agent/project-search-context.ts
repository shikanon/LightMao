import type { ProjectSearchResult } from './project-search.ts';

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const integer = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const path = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 400;

/** Keep pagination and whole locations ahead of bulky snippets. Backend scan
 * completion and the number of rows shown to the model are separate facts. */
export function projectSearchContext(value: unknown, limit: number): string | undefined {
  if (
    !record(value) ||
    value.protocolVersion !== 'project-search-v1' ||
    value.offsetEncoding !== 'utf16-code-units' ||
    !digest(value.querySha256) ||
    typeof value.complete !== 'boolean' ||
    typeof value.truncated !== 'boolean' ||
    !(value.stoppedBy === null || typeof value.stoppedBy === 'string') ||
    !record(value.scope) ||
    !path(value.scope.path) ||
    value.scope.textOnly !== true ||
    typeof value.scope.resumed !== 'boolean' ||
    typeof value.scope.enumerationComplete !== 'boolean' ||
    !(value.scope.glob === undefined || typeof value.scope.glob === 'string') ||
    (value.alsoFoundIn !== undefined &&
      (!Array.isArray(value.alsoFoundIn) ||
        value.alsoFoundIn.length > 8 ||
        !value.alsoFoundIn.every(path))) ||
    (value.scanVersion !== undefined && !digest(value.scanVersion)) ||
    (value.blockedVersion !== undefined && !digest(value.blockedVersion)) ||
    !Array.isArray(value.matches) ||
    value.matches.length > 8 ||
    !(
      value.next === null ||
      (record(value.next) &&
        path(value.next.path) &&
        integer(value.next.offset) &&
        digest(value.next.fileSha256) &&
        value.next.querySha256 === value.querySha256)
    )
  )
    return;
  for (const match of value.matches) {
    if (
      !record(match) ||
      !path(match.path) ||
      (match.role !== undefined &&
        !['declaration', 'call', 'reference'].includes(String(match.role))) ||
      (match.caller !== undefined &&
        (typeof match.caller !== 'string' || match.caller.length > 100)) ||
      (match.count !== undefined && (!integer(match.count) || match.count < 1)) ||
      (match.lowerBound !== undefined && typeof match.lowerBound !== 'boolean') ||
      !integer(match.line) ||
      match.line < 1 ||
      !integer(match.charOffset) ||
      !integer(match.matchLength) ||
      match.matchLength < 1 ||
      !digest(match.fileSha256) ||
      !integer(match.totalChars) ||
      match.charOffset + match.matchLength > match.totalChars ||
      !integer(match.snippetOffset) ||
      !integer(match.snippetEnd) ||
      typeof match.snippet !== 'string' ||
      match.snippetEnd !== match.snippetOffset + match.snippet.length ||
      match.snippetEnd > match.totalChars ||
      match.snippetOffset > match.charOffset ||
      match.snippetEnd < match.charOffset + match.matchLength
    )
      return;
  }
  const result = value as unknown as ProjectSearchResult;
  const locations = result.matches.map((match) => ({
    path: match.path,
    role: match.role,
    caller: match.caller,
    count: match.count,
    lowerBound: match.lowerBound,
    line: match.line,
    charOffset: match.charOffset,
    matchLength: match.matchLength,
    fileSha256: match.fileSha256,
    totalChars: match.totalChars,
  }));
  let includeScope = true,
    diagnostics = true;
  const extra = result.alsoFoundIn?.slice() ?? [];
  // Share a source excerpt only for adjacent, overlapping windows of
  // the same version. Every position remains individually addressable.
  const withExcerpts = (rows: typeof locations) => {
    const annotated = rows.map((row, i) => ({
      ...row,
      snippetOffset: result.matches[i].snippetOffset,
      snippetEnd: result.matches[i].snippetEnd,
      snippet: result.matches[i].snippet,
    }));
    const visible: ((typeof annotated)[number] | (typeof locations)[number])[] = [];
    let previous: (typeof annotated)[number] | undefined;
    for (const match of annotated) {
      if (
        previous &&
        previous.path === match.path &&
        previous.fileSha256 === match.fileSha256 &&
        previous.snippetOffset <= match.snippetOffset &&
        previous.snippetEnd >= match.snippetOffset &&
        match.snippetEnd - previous.snippetOffset <= 800
      ) {
        const overlap = previous.snippetEnd - match.snippetOffset;
        if (
          previous.snippet.slice(
            match.snippetOffset - previous.snippetOffset,
            match.snippetEnd - previous.snippetOffset,
          ) === match.snippet.slice(0, overlap)
        ) {
          previous.snippet += match.snippet.slice(overlap);
          previous.snippetEnd = Math.max(previous.snippetEnd, match.snippetEnd);
          visible.push(rows[visible.length]);
          continue;
        }
      }
      visible.push(match);
      previous = match;
    }
    return visible;
  };
  const render = (rows: typeof locations, excerpts: boolean) =>
    JSON.stringify({
      protocolVersion: result.protocolVersion,
      querySha256: result.querySha256,
      offsetEncoding: result.offsetEncoding,
      ...(includeScope ? { scope: result.scope } : { scopeInArchive: true }),
      complete: result.complete,
      truncated: result.truncated,
      stoppedBy: result.stoppedBy,
      next: result.next,
      sourceMatches: result.matches.length,
      displayedMatches: rows.length,
      archivedMatches: result.matches.length - rows.length,
      paginationMeaning: 'next continues the scan; archivedMatches remain in this result archive',
      matches: excerpts ? withExcerpts(rows) : rows,
      referenceOnly: true,
      coverage: 'located snippets only; not whole-file reading or project verification',
      scanDiagnosticsInArchive: true,
      ...(extra.length && { alsoFoundIn: extra }),
      ...(diagnostics && {
        scanned: result.scanned,
        skipped: result.skipped,
        guidance: result.guidance,
        issue: result.issues?.[0],
      }),
    });
  while (extra.length && render(locations.slice(0, 1), false).length > limit) extra.pop();
  if (render(locations.slice(0, 1), false).length > limit) diagnostics = false;
  if (render([], false).length > limit) includeScope = false;
  if (render([], false).length > limit) return;
  const shown: typeof locations = [];
  for (const location of locations) {
    if (render([...shown, location], false).length > limit) break;
    shown.push(location);
  }
  // Never cut a JSON row or a cursor. Exact snippets are optional and only
  // included if all the selected rows and their provenance still fit together.
  const full = render(shown, true);
  return full.length <= limit ? full : render(shown, false);
}
