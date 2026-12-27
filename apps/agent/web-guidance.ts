import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { IsolatedExecutor } from './isolation.ts';

export const searchWebGuidanceInput = z.object({ query: z.string().trim().min(1).max(500) }).strict();
export const readWebGuidanceInput = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,100}$/),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(4000).optional(),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();
/** Only search/retrieve are reachable. stdout is normalized without modifying
 * the upstream CLI. Large retrieves read only the CLI's own scratch output. */
const worker = Buffer.from(`
import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const chunks=[];for await(const chunk of process.stdin) chunks.push(chunk);
const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
if(!['search','retrieve'].includes(input.operation)) throw Error('Unsupported operation');
let stdout='',stderr='',stderrTruncated=false,finished=false;
const write=process.stdout.write.bind(process.stdout),exit=process.exit.bind(process);
process.stdout.write=(chunk)=>{stdout+=chunk.toString();if(stdout.length>262144) throw Error('Guidance output limit');return true};
process.stderr.write=(chunk)=>{stderr+=chunk.toString();if(stderr.length>32768){stderr=stderr.slice(0,32768);stderrTruncated=true}return true};
function finish(code){
 if(finished)return;finished=true;
 if(!code&&input.operation==='retrieve'){
  const match=stdout.match(/saved to (.+) to prevent CLI stdout truncation\\./);
  if(match){
   const path=realpathSync(match[1]),scratch=realpathSync(process.env.TMPDIR);
   if(dirname(path)!==scratch||!/^mwg-guide-[0-9]+-[0-9]+\\.md$/.test(basename(path))) throw Error('Unexpected CLI scratch file');
   stdout=readFileSync(path,'utf8');
  }
 }
 write(JSON.stringify({ok:code===0,stdout,stderr,stderrTruncated}));
}
process.exit=code=>{finish(Number(code)||0);exit(0)};
process.once('beforeExit',()=>finish(Number(process.exitCode)||0));
process.chdir(dirname(process.argv[1]));
process.env.DISABLE_TELEMETRY='1';
process.env.ENABLE_FILE_LOGGING='false';
process.argv=[process.execPath,input.cli,input.operation,input.argument,'--skill-version',input.skillVersion];
await import(pathToFileURL(input.cli).href);
`, 'utf8');

export class WebGuidance {
  constructor(readonly executor: IsolatedExecutor) {}
  async invoke(operation: 'search' | 'retrieve', argument: string, signal?: AbortSignal) {
    const root = resolve(import.meta.dirname, '../../dist/runtime/web-guidance');
    const provenance = JSON.parse(await readFile(resolve(root, 'provenance.json'), 'utf8'));
    if (provenance.protocol !== 'lightmao-modern-web-guidance-v1' || provenance.version !== '1.0.0' ||
        provenance.skillVersion !== '2026_11_09-5bcc021b') throw Error('官方Web指南版本不匹配');
    if (!Array.isArray(provenance.files) || provenance.files.length > 300 ||
      !provenance.files.some((f: { path: string }) => f.path === 'skills/modern-web-guidance/modern-web.mjs'))
      throw Error('官方Web指南文件清单无效');
    for (const file of provenance.files) {
      if (typeof file.path !== 'string' || !/^[a-zA-Z0-9_./-]+$/.test(file.path) ||
          file.path.startsWith('/') || file.path.split('/').some((part: string) => !part || part === '..'))
        throw Error('官方Web指南路径无效');
      signal?.throwIfAborted();
      const bytes = await readFile(resolve(root, file.path));
      if (bytes.length !== file.bytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256)
        throw Error('官方Web指南发行字节已变化');
    }
    const status = await this.executor.ready();
    if (!status.available) throw Error(status.error || '指南隔离器不可用');
    const result = await this.executor.runJSON<{ ok: boolean; stdout: string; stderr: string; stderrTruncated: boolean }>(
      this.executor.executable, [], {
        root, writable: false, sensitive: false, timeoutMs: 15000, outputBytes: 320 * 1024,
        env: { DISABLE_TELEMETRY: '1', ENABLE_FILE_LOGGING: 'false' },
      }, {
        operation, argument, cli: resolve(root, 'skills/modern-web-guidance/modern-web.mjs'),
        skillVersion: provenance.skillVersion,
      }, signal, { source: worker, extension: 'mjs' },
    );
    return { result, source: {
      protocol: provenance.protocol, package: provenance.package, version: provenance.version,
      skillVersion: provenance.skillVersion, upstream: provenance.upstream,
      npmIntegrity: provenance.npmIntegrity, license: provenance.license,
      manifestSha256: createHash('sha256').update(JSON.stringify(provenance)).digest('hex'),
      mode: 'official-offline-cli', telemetry: false, grantsPermissions: false,
    } };
  }
  async search(raw: unknown, signal?: AbortSignal) {
    const { query } = searchWebGuidanceInput.parse(raw);
    const { result, source } = await this.invoke('search', query, signal);
    if (!result.ok) throw Error('官方Web指南搜索失败：' + result.stderr.slice(0, 1000) +
      (result.stderr.length > 1000 || result.stderrTruncated ? '（错误输出已截断）' : ''));
    const entries = JSON.parse(result.stdout);
    if (!Array.isArray(entries) || entries.length > 20 ||
      entries.some(entry => typeof entry.id !== 'string' || typeof entry.description !== 'string'))
      throw Error('官方Web搜索结果格式无效');
    return { source, query, guides: entries };
  }
  async read(raw: unknown, signal?: AbortSignal) {
    const { id, offset = 0, limit = 2400, expectedSha256 } = readWebGuidanceInput.parse(raw);
    const { result, source } = await this.invoke('retrieve', id, signal);
    if (!result.ok) {
      const reason = result.stderr.trim();
      const receipt = {
        source, id, grantsPermissions: false, nextOffset: null,
        ...(result.stderrTruncated ? { truncated: true } : {}),
      };
      // This pinned CLI reports an opt-in decision as a CAUTION block. Other
      // nonzero exits (including missing IDs) are failed reads, not policy.
      return /^> \[!CAUTION\]/m.test(reason)
        ? { ...receipt, refused: true, reason }
        : { ...receipt, error: reason || '官方Web指南读取失败' };
    }
    const text = result.stdout;
    const sha256 = createHash('sha256').update(text).digest('hex');
    if (expectedSha256 && expectedSha256 !== sha256) throw Error('官方指南SHA已变化，未返回旧页');
    if (offset > text.length) throw Error('指南分页偏移越界');
    const end = Math.min(text.length, offset + limit);
    return { source, id, sha256, totalChars: text.length, offset,
      nextOffset: end < text.length ? end : null, text: text.slice(offset, end) };
  }
}
