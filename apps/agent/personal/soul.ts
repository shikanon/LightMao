import {
  mkdirSync,
  openSync,
  closeSync,
  writeFileSync,
  renameSync,
  readFileSync,
  lstatSync,
  unlinkSync,
  fsyncSync,
  linkSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { PersonalSoul } from '../../../packages/shared/personal-agent.ts';
import { defaultSoul } from './default-soul.ts';
import { type Account, hash, reject } from './account.ts';

export const soulLimit = 16000;
type Accepted = { id: string; revision: number; content: string; previous?: string };
const encode = (text: string) => text.trim() + '\n';

export class PersonalSoulStore {
  private readonly dir: string;
  readonly path: string;
  constructor(private account: Account) {
    const { globalDir, owner, environment } = account;
    this.dir = join(
      globalDir,
      'personal',
      environment,
      /^[a-zA-Z0-9_-]{1,100}$/.test(owner) ? owner : hash(owner),
    );
    this.path = join(this.dir, 'soul.md');
  }
  private replace(text: string, initial = false) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = join(this.dir, randomUUID() + '.tmp');
    const fd = openSync(temp, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, encode(text));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (initial) linkSync(temp, this.path);
      else renameSync(temp, this.path);
    } finally {
      try {
        unlinkSync(temp);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
  }
  private external() {
    let fingerprint = '';
    try {
      const stat = lstatSync(this.path);
      fingerprint = hash([stat.dev, stat.ino, stat.size, stat.mtimeMs]);
      if (!stat.isFile() || stat.size > soulLimit * 4 + 8) throw Error();
      const raw = readFileSync(this.path);
      fingerprint = hash(raw);
      const content = new TextDecoder('utf-8', { fatal: true }).decode(raw).trim();
      if (!content || content.length > soulLimit || content.includes('\0')) throw Error();
      return { content, fingerprint };
    } catch {
      return { fingerprint, issue: '人格文件缺失、格式错误或过长。仍在使用上次接受的版本。' };
    }
  }
  private accepted() {
    const current = this.account.get<Accepted>('soul');
    if (current) return current;
    try {
      this.replace(defaultSoul, true);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    return this.account.put<Accepted>('soul', {
      id: this.account.key,
      revision: 1,
      content: defaultSoul,
    });
  }
  read(): PersonalSoul {
    const state = this.accepted();
    const { content: external, issue, fingerprint } = this.external();
    const changed = !!external && external !== state.content;
    return {
      content: state.content,
      path: this.path,
      revision: state.revision,
      hasPrevious: !!state.previous,
      fingerprint,
      issue: issue || (changed ? '发现外部改动。确认采纳之前仍使用上次保存的版本。' : undefined),
      external: changed ? external : undefined,
    };
  }
  update(input: {
    revision: number;
    fingerprint: string;
    action: 'write' | 'undo' | 'reset' | 'adopt' | 'discard';
    content?: string;
  }) {
    const current = this.read();
    if (input.revision !== current.revision || current.fingerprint !== input.fingerprint)
      reject(409, '人格刚刚变更，请重新加载后再保存。');
    const prior = this.accepted();
    const next =
      input.action === 'undo'
        ? prior.previous
        : input.action === 'reset'
          ? defaultSoul
          : input.action === 'adopt'
            ? current.external
            : input.action === 'discard'
              ? prior.content
              : input.content?.trim();
    if (!next || next.length > soulLimit || next.includes('\0'))
      return reject(400, '请输入有效的 Markdown 人格内容。');
    // Preserve an unexpected external or corrupt file; never use it as the trusted rollback.
    if (current.issue && current.fingerprint && input.action !== 'adopt') {
      const s = lstatSync(this.path);
      if (!s.isFile()) return reject(409, '请检查人格文件路径，无法安全替换。');
      if (s.size > 4 * 1024 * 1024) return reject(409, '原文件过大，请先移走原文件。');
      const target = join(this.dir, 'soul.' + randomUUID() + '.bak');
      writeFileSync(target, readFileSync(this.path), { flag: 'wx', mode: 0o600 });
    }
    this.replace(next);
    this.account.put<Accepted>('soul', {
      id: this.account.key,
      revision: prior.revision + 1,
      content: next,
      previous: next === prior.content ? prior.previous : prior.content,
    });
    return this.read();
  }
}
