import { resourcePath } from './resource-leases.ts';
import { isPlaytestMediaResource } from './playtest-resources.ts';

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const own = (value: Record<string, unknown>, key: string) =>
  Object.prototype.hasOwnProperty.call(value, key);
const pointerKey = (value: string) => value.replaceAll('~', '~0').replaceAll('/', '~1');
const excerpt = (text: string, limit = 240) => {
  let result = '';
  for (const character of text) {
    if (Buffer.byteLength(result + character) > limit) break;
    result += character;
  }
  return result;
};

export function isGameAssetDeclarationPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.endsWith('/') || /[:?#\u007f]/u.test(value)) return false;
  try {
    return resourcePath(value) === value &&
      (isPlaytestMediaResource(value) || /\.json$/iu.test(value));
  } catch { return false; }
}

export type GameAssetDeclaration = {
  slot: string;
  path: string;
  use?: string;
  requirement: 'required' | 'optional' | 'unspecified';
  runtimePaths: string[];
};
export type GameAssetDeclarations =
  { status: 'absent' } |
  { status: 'invalid'; issues: Array<{ path: string; detail: string }> } |
  { status: 'declared'; collectionPath: '/assets/slots' | '/assetSlots';
    slots: GameAssetDeclaration[] };

/** Explicit declarations only. Collection aliases never infer missing assets,
 * combine competing requirements or authorize file writes or game acceptance. */
export function readGameAssetDeclarations(contract: unknown): GameAssetDeclarations {
  if (!object(contract)) return { status: 'absent' };
  const canonical = object(contract.assets) && own(contract.assets, 'slots');
  const alias = own(contract, 'assetSlots');
  const invalid = (path: string, detail: string): GameAssetDeclarations => ({
    status: 'invalid', issues: [{ path: path.slice(0, 240), detail }],
  });
  if (!canonical && !alias) return { status: 'absent' };
  if (canonical && alias)
    return invalid('/assetSlots',
      'assets.slots与assetSlots同时声明素材，来源不唯一。保留一个集合及其全部要求，不合并或静默忽略另一份。');
  const collectionPath = canonical ? '/assets/slots' as const : '/assetSlots' as const;
  const raw = canonical ? (contract.assets as Record<string, unknown>).slots : contract.assetSlots;
  const entries = Array.isArray(raw)
    ? raw.map((value, index) => ({ key: undefined, value, pointer: collectionPath + '/' + index }))
    : object(raw) ? Object.entries(raw).map(([key, value]) => ({
        key, value, pointer: collectionPath + '/' + pointerKey(key),
      })) : undefined;
  if (!entries || !entries.length || entries.length > 128)
    return invalid(collectionPath, '素材声明必须是1–128项的数组或按slot索引的对象。');
  const ids = new Set<string>();
  const slots: GameAssetDeclaration[] = [];
  for (const { key, value, pointer } of entries) {
    if (!object(value)) return invalid(pointer, '每个素材槽位须为对象。');
    const slot = value.slot ?? key;
    if (typeof slot !== 'string' || !/^[\w:.-]{1,100}$/u.test(slot) ||
      (key !== undefined && slot !== key) || ids.has(slot))
      return invalid(pointer + '/slot',
        'slot必须是唯一的1–100字符标识（字母、数字、下划线、冒号、点或短横线），且与对象键一致。');
    if (!isGameAssetDeclarationPath(value.path))
      return invalid(pointer + '/path', '素材path须是当前工程内的具体媒体或JSON文件路径。');
    if (value.use !== undefined && (typeof value.use !== 'string' || value.use.length > 4000))
      return invalid(pointer + '/use', 'use须为4000字符以内的用途说明。');
    if (value.required !== undefined && typeof value.required !== 'boolean')
      return invalid(pointer + '/required', 'required须为布尔值；未声明时保持未知。');
    if (value.runtimePaths !== undefined && (!Array.isArray(value.runtimePaths) ||
      value.runtimePaths.length > 8 || !value.runtimePaths.every(isGameAssetDeclarationPath)))
      return invalid(pointer + '/runtimePaths', 'runtimePaths须为至多8个明确的合法素材文件路径。');
    ids.add(slot);
    slots.push({
      slot, path: value.path,
      ...(typeof value.use === 'string' ? { use: excerpt(value.use) } : {}),
      requirement: value.required === true ? 'required' : value.required === false ? 'optional' : 'unspecified',
      runtimePaths: [...new Set((value.runtimePaths as string[] | undefined) ?? [])],
    });
  }
  return { status: 'declared', collectionPath, slots };
}
