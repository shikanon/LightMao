const { readFile, writeFile, rename, mkdir, rm } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');

// One encrypted secret per Electron profile. Only the main process can read it.
function voiceCredentials(profile, storage) {
  const file = join(profile, 'voice-bailian.bin');
  return {
    configured: () => existsSync(file),
    async read() {
      if (!existsSync(file)) throw Error('请先在「设置 → 桌面宠物」配置百炼 API Key。');
      try {
        return (await storage.decryptStringAsync(await readFile(file))).result;
      } catch {
        throw Error('无法解锁语音密钥，请在「桌面宠物」中重新配置。');
      }
    },
    async save(key) {
      if (key === null) return rm(file, { force: true });
      if (typeof key !== 'string' || !/^sk-[\w.-]{12,1024}$/.test(key.trim()))
        throw Error('请输入完整的百炼 API Key');
      const temp = file + '.' + randomUUID();
      try {
        if (!(await storage.isAsyncEncryptionAvailable())) throw Error();
        const data = await storage.encryptStringAsync(key.trim());
        await mkdir(profile, { recursive: true, mode: 0o700 });
        await writeFile(temp, data, { mode: 0o600, flag: 'wx' });
        await rename(temp, file);
      } catch {
        throw Error('无法安全保存语音密钥，请检查系统钥匙串或凭据管理器。');
      } finally {
        await rm(temp, { force: true }).catch(() => {});
      }
    },
  };
}

module.exports = { voiceCredentials };
