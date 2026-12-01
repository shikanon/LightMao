import type { Store } from '../../packages/shared/store.ts';
import type { DeviceActivity } from '../../packages/shared/account.ts';
import { catalog } from '../../packages/shared/catalog.ts';

const builtinTools = new Map<string, { id: string; name: string } | null>();
for (const plugin of catalog)
  for (const tool of plugin.tools)
    builtinTools.set(tool, builtinTools.has(tool) ? null : { id: plugin.id, name: plugin.name });

export function deviceActivity(
  store: Store,
  owner: string,
  connections: { id: string; name: string }[],
): DeviceActivity {
  const longest = store.db
    .prepare(
      `
    SELECT max(round((julianday(json_extract(data,'$.endedAt')) -
      julianday(json_extract(data,'$.startedAt'))) * 86400000.0)) AS ms
    FROM records WHERE kind='run' AND owner=? AND json_extract(data,'$.status')='completed'
  `,
    )
    .get(owner) as { ms: number | null };
  const skills = store.db
    .prepare(
      `
    WITH reads AS (
      SELECT json_extract(data,'$.runId') AS run,
        CASE WHEN json_valid(json_extract(data,'$.argsSummary'))
          THEN json_extract(data,'$.argsSummary') END AS args
      FROM records WHERE kind='tool-detail' AND owner=?
        AND json_extract(data,'$.name')='read_skill_resource'
        AND json_extract(data,'$.state')='completed' AND json_extract(data,'$.isError')=0
    ), distinct_uses AS (
      SELECT DISTINCT run, json_extract(args,'$.skillId') AS skill FROM reads
      WHERE run IS NOT NULL AND json_type(args,'$.skillId')='text'
    )
    SELECT count(DISTINCT skill) AS explored, count(*) AS uses FROM distinct_uses
  `,
    )
    .get(owner) as { explored: number; uses: number };
  const tools = store.db
    .prepare(
      `
    SELECT json_extract(data,'$.name') AS name, count(*) AS count
    FROM records WHERE kind='tool-detail' AND owner=?
      AND json_extract(data,'$.state')='completed' AND json_extract(data,'$.isError')=0
    GROUP BY name
  `,
    )
    .all(owner) as { name: string | null; count: number }[];
  const mcp = new Map(
    connections.map((item) => [
      item.id.replaceAll('-', '').slice(0, 12),
      { id: item.id, name: item.name },
    ]),
  );
  const counts = new Map<string, DeviceActivity['plugins'][number]>();
  for (const row of tools) {
    const mcpId = /^mcp_([a-f0-9]{12})_[a-f0-9]{12}$/.exec(row.name || '')?.[1];
    const plugin = mcpId ? mcp.get(mcpId) : builtinTools.get(row.name || '');
    if (!plugin) continue;
    const count = counts.get(plugin.id)?.count || 0;
    counts.set(plugin.id, { ...plugin, count: count + row.count });
  }
  return {
    longestRunMs: longest.ms === null ? null : Math.max(0, longest.ms),
    exploredSkills: skills.explored,
    skillUses: skills.uses,
    plugins: [...counts.values()]
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, 5),
  };
}
