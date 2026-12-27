import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const { createVoiceControl, parseCommand } = createRequire(import.meta.url)(
  '../apps/desktop/voice-control.cjs',
);

test('only unambiguous spoken actions use the local fast path', () => {
  assert.deepEqual(parseCommand('轻喵，请帮我打开计算器。'), {
    action: 'open',
    name: 'calculator',
  });
  assert.deepEqual(parseCommand('打开记事本'), { action: 'open', name: 'editor' });
  assert.deepEqual(parseCommand('切换到访达'), { action: 'open', name: 'files' });
  assert.deepEqual(parseCommand('启动文件资源管理器'), { action: 'open', name: 'files' });
  assert.deepEqual(parseCommand('请打开浏览器！'), { action: 'open', name: 'browser' });
  assert.deepEqual(parseCommand('点击「继续」按钮。'), { action: 'click', name: '继续' });
  assert.deepEqual(parseCommand('按下 Control + C'), { action: 'key', key: 'copy' });
  assert.deepEqual(parseCommand('按回车键。'), { action: 'key', key: 'return' });
  assert.deepEqual(parseCommand('向下滚动。'), { action: 'key', key: 'pageDown' });
  assert.deepEqual(parseCommand('读屏'), { action: 'read' });
  assert.deepEqual(parseCommand('现在是什么窗口？'), { action: 'current' });
  for (const text of [
    '帮我打开计算器，然后输入123',
    '打开浏览器并搜索轻喵',
    '点击保存，再去桌面找到文件',
    '输入文字然后发送',
    '打开C:\\Downloads\\launch.exe',
    '运行脚本',
    '按 Ctrl + Alt + Del',
    '不要点击确定',
    '复制文件夹',
    '选中第二行的删除按钮',
  ])
    assert.equal(parseCommand(text), null, text);
});

test('dictation is literal Unicode data, not a shell or keyboard macro', () => {
  const raw = ' {ENTER} $env:HOME %PATH% `脚本` 中文 🚀。';
  assert.deepEqual(parseCommand('输入「' + raw + '」。'), { action: 'type', text: raw });
  assert.deepEqual(parseCommand('请帮我输入：你好，轻喵。'), {
    action: 'type',
    text: '你好，轻喵',
  });
  assert.throws(() => parseCommand('输入 a\nb'), /一行/);
  assert.throws(() => parseCommand('输入 ' + 'a'.repeat(501)), /500/);
});

for (const platform of ['darwin', 'win32']) {
  test(
    platform + ' dispatches fixed actions, checks native responses and bounds visible labels',
    async () => {
      const actions: string[] = [];
      const control = createVoiceControl({
        platform,
        run: async (os: string, command: { action: string; excludePid: number; name?: string }) => {
          assert.equal(os, platform);
          assert.equal(command.excludePid, process.pid);
          actions.push(command.action);
          if (command.name === '确定') return { error: 'ambiguous' };
          if (command.action === 'type') return { error: 'field' };
          if (command.action === 'key') return { ok: false };
          return { app: 'TestApp', ok: true, labels: [null, '按钮', '内容', 'x'.repeat(1000)] };
        },
      });
      assert.equal(await control.execute('打开计算器'), '已打开TestApp');
      assert.equal(await control.execute('帮我完成这个复杂任务'), null);
      assert.equal(
        await control.execute('读一下当前窗口'),
        'TestApp · 按钮、内容、' + 'x'.repeat(48),
      );
      assert.equal(await control.execute('点击保存'), '已点击「保存」');
      await assert.rejects(control.execute('点击确定'), /同名/);
      await assert.rejects(control.execute('输入测试'), /非密码/);
      await assert.rejects(control.execute('全选'), /未能确认/);
      assert.deepEqual(actions, ['open', 'read', 'click', 'click', 'type', 'key']);
    },
  );
}

test('cancellation prevents dispatch and late success acknowledgements', async () => {
  const cancel = new AbortController();
  let calls = 0;
  const control = createVoiceControl({
    platform: 'darwin',
    run: async (_platform: string, _command: unknown, signal: AbortSignal) => {
      calls++;
      assert.equal(signal, cancel.signal);
      cancel.abort();
      return { ok: true, app: 'TestApp' };
    },
  });
  await assert.rejects(control.execute('点击提交', cancel.signal), { name: 'AbortError' });
  await assert.rejects(control.execute('点击提交', cancel.signal), { name: 'AbortError' });
  assert.equal(calls, 1);
  assert.equal(await createVoiceControl({ platform: 'linux' }).execute('全选'), null);
});
