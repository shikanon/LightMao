import { createHash } from 'node:crypto';
import { snapshotEngineProject } from './engine-snapshot.ts';
import { readProjectFile } from './sandbox.ts';
import { contractSourceInventory, contractSourceLimits,
  type ContractSourcePacket } from './game-contract-source-dependencies.ts';

/** Host-only, read-only worker batch. Individual module targets never select
 * reads; the entire actual executable inventory is indexed before and after.
 * File/path/link isolation remains the existing project reader's boundary. */
export async function readContractSourcePacket(root: string, expectedSha256: unknown, sourcePaths?: string[]): Promise<ContractSourcePacket> {
  if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(expectedSha256))
    throw Error('源码依赖批量读取缺少完整源版本');
  const before = await snapshotEngineProject(root, false, false, sourcePaths);
  if (before.sha256 !== expectedSha256) throw Error('源码依赖工程在读取前变化');
  const files: ContractSourcePacket['files'] = [];
  for (const file of contractSourceInventory(before)) {
    if (/\.wasm$/iu.test(file.path)) throw Error('源码依赖格式尚未支持:' + file.path);
    const text = await readProjectFile(root, file.path, undefined, contractSourceLimits.fileBytes);
    if (Buffer.byteLength(text) !== file.bytes ||
      createHash('sha256').update(text).digest('hex') !== file.sha256)
      throw Error('源码依赖原文变化或读取不完整:' + file.path);
    files.push({ ...file, text });
  }
  const after = await snapshotEngineProject(root, false, false, sourcePaths);
  if (JSON.stringify(after) !== JSON.stringify(before)) throw Error('源码依赖工程在读取期间变化');
  return { protocol: 'game-contract-source-packet-v1', snapshot: before, files };
}
