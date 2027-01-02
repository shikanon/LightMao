const { spawn } = require('node:child_process');
const { resolve } = require('node:path');

// The only native entry points exposed to the trusted workbench. This never
// accepts characteristic UUIDs, paths, arbitrary bytes, or authentication keys.
function cardRequest(q, control) {
  if (!q || typeof q !== 'object') throw Error('无效的卡片请求');
  const ref = (value, n) =>
    typeof value === 'string' && value.length === n && /^[a-f0-9]+$/.test(value);
  const byte = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
  switch (q.op) {
    case 'scan':
    case 'confirm':
    case 'disconnect':
      return { op: q.op };
    case 'forget':
    case 'connect':
      if (typeof q.id === 'string' && /^[A-F0-9]{8}(?:-[A-F0-9]{4}){3}-[A-F0-9]{12}$/i.test(q.id))
        return { op: q.op, id: q.id };
      break;
    case 'assistant':
      if (typeof q.enabled === 'boolean') return { op: q.op, enabled: q.enabled };
      break;
    case 'transcribe':
      if (byte(q.turn, 1, 0xffffffff) && typeof q.ticket === 'string' && q.ticket.length <= 43)
        return { op: q.op, turn: q.turn, ticket: q.ticket };
      break;
    case 'chat':
      if (
        byte(q.turn, 1, 0xffffffff) &&
        byte(q.kind, 1, 3) &&
        typeof q.text === 'string' &&
        Buffer.byteLength(JSON.stringify(q.text)) <= 3400
      )
        return { op: q.op, turn: q.turn, kind: q.kind, text: q.text };
      break;
    case 'profile': {
      const { id, avatar, palette, name, bio, link } = q.profile || {};
      if (
        ref(id, 32) &&
        byte(avatar, 0, 1) &&
        byte(palette, 0, 2) &&
        [name, bio, link].every((v) => typeof v === 'string' && v.length <= 96)
      )
        return { op: q.op, profile: { id, avatar, palette, name, bio, link } };
      break;
    }
    case 'clear':
      if (byte(q.reason, 1, 5)) return { op: q.op, reason: q.reason };
      break;
    case 'state': {
      const { ctx, rev, target, alias, state, allow, ttlMs, permit } = q.state || {};
      if (
        ref(ctx, 16) &&
        ref(target, 16) &&
        ref(permit, 16) &&
        byte(rev, 1, 0xffffffff) &&
        typeof alias === 'string' &&
        /^[A-Z][0-9]$/.test(alias) &&
        byte(state, 0, 10) &&
        byte(allow, 0, control ? 7 : 3) &&
        byte(ttlMs, 1000, 20000)
      )
        return { op: q.op, state: { ctx, rev, target, alias, state, allow, ttlMs, permit } };
      break;
    }
    case 'result':
      if (ref(q.id, 32) && byte(q.phase, 1, 4) && byte(q.code, 0, 9))
        return { op: q.op, id: q.id, phase: q.phase, code: q.code };
  }
  throw Error('卡片参数无效');
}

function registerCard({ ipcMain, win, trusted, powerMonitor, root, apiBase, control }) {
  let child,
    assistant = false,
    canSpeak = false,
    turn = 0,
    locked = false;
  function notify(event) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed())
      win.webContents.send('lightmao:card-event', event);
  }
  const speech = require('./card-speech.cjs').cardSpeech(apiBase, notify);
  function disableVoice() {
    assistant = false;
    speech.close();
  }
  function shutdown(text = '轻喵卡已断开。') {
    disableVoice();
    canSpeak = false;
    turn = 0;
    const p = child;
    child = undefined;
    if (p) {
      p.stdin.destroy();
      p.kill();
      notify({ type: 'disconnected', text });
    }
  }
  const failed = () => shutdown('轻喵卡服务未就绪，请检查安装与蓝牙权限后重试。');
  function start() {
    const p = spawn(resolve(root, 'dist/runtime/lightmao-card'), [], {
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME, LANG: 'zh_CN.UTF-8' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    child = p;
    const lost = () => {
      if (child === p) failed();
    };
    p.once('error', lost);
    p.once('exit', lost);
    p.stdin.on('error', lost);
    let buffer = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (data) => {
      if (p !== child) return;
      buffer += data;
      while (buffer.includes('\n')) {
        const split = buffer.indexOf('\n');
        if (split > 350000) return lost();
        try {
          const event = JSON.parse(buffer.slice(0, split));
          if (event.type === 'voice') {
            buffer = buffer.slice(split + 1);
            if (!assistant) continue;
            if (event.turn <= turn || !speech.begin(event)) return lost();
            turn = event.turn;
            continue;
          }
          if (split > 4096) return lost();
          if (event.type === 'ready' || event.type === 'disconnected') {
            disableVoice();
            canSpeak = event.type === 'ready' && !!(event.caps & 16);
            turn = 0;
          }
          if (
            ![
              'status',
              'device',
              'ready',
              'verify',
              'profileResult',
              'error',
              'disconnected',
              'query',
              'command',
            ].includes(event.type)
          )
            return lost();
          notify(event);
        } catch {
          return lost();
        }
        buffer = buffer.slice(split + 1);
      }
      if (buffer.length > 350000) lost();
    });
  }
  ipcMain.handle('lightmao:card', (event, input) => {
    trusted(event);
    if (input?.op === 'supported') return { control };
    if (input?.op === 'disconnect') {
      shutdown();
      return;
    }
    if (locked || process.platform !== 'darwin') throw Error('蓝牙服务不可用');
    const q = cardRequest(input, control);
    if (q.op === 'scan' && !child) start();
    if (!child || !child.stdin.writable) throw Error('请重新搜索轻喵卡');
    if (q.op === 'assistant') {
      if (!canSpeak) throw Error('卡片不支持语音');
      if (!q.enabled) disableVoice();
      else assistant = true;
    }
    if (q.op === 'transcribe') {
      if (assistant && q.turn === turn) speech.start(turn, q.ticket);
      return; // Never write the service ticket to the helper.
    }
    if (q.op === 'chat' && (!assistant || q.turn !== turn)) return;
    if (!child.stdin.write(JSON.stringify(q) + '\n')) failed();
  });
  const lock = () => {
    locked = true;
    shutdown('电脑已锁定，请重新连接。');
  };
  const unlock = () => {
    locked = false;
  };
  const sleep = () => shutdown('电脑休眠，请重新连接。');
  powerMonitor.on('lock-screen', lock);
  powerMonitor.on('unlock-screen', unlock);
  powerMonitor.on('suspend', sleep);
  win.webContents.on('did-start-navigation', (_, details) => {
    if (details.isMainFrame && !details.isSameDocument) shutdown();
  });
  win.webContents.on('render-process-gone', () => shutdown());
  win.webContents.once('destroyed', () => {
    powerMonitor.off('lock-screen', lock);
    powerMonitor.off('unlock-screen', unlock);
    powerMonitor.off('suspend', sleep);
    shutdown();
  });
}
module.exports = { cardRequest, registerCard };
