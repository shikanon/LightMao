const { randomUUID } = require('node:crypto');
const { connectVoice } = require('./voice-realtime.cjs');

// One live call per pairing. Keep voice credentials and the service socket on
// the desktop. The phone exchanges short PCM blocks over its paired transport.
function phoneVoice(dispatch, apiBase, connect = connectVoice) {
  let current;
  function close() {
    const call = current;
    current = undefined;
    if (!call) return;
    clearTimeout(call.timer);
    call.stream?.close();
  }
  function keepAlive(call) {
    clearTimeout(call.timer);
    call.timer = setTimeout(close, 12000);
    call.timer.unref();
  }
  async function handle(q) {
    if (q.op === 'start') {
      close();
      const mode = q.mode === 'dictate' ? 'control' : 'chat';
      const call = { id: randomUUID(), events: [], size: 0, ready: false };
      current = call;
      const result = await dispatch({ action: 'voiceTicket', mode });
      if (call !== current) return { error: '通话已结束' };
      if (!/^[\w-]{43}$/.test(result?.ticket || '')) {
        close();
        return { error: result?.error || '无法连接语音服务' };
      }
      keepAlive(call);
      try {
        call.stream = connect({
          apiBase,
          mode,
          ticket: result.ticket,
          // Dictation is returned for editing. Never execute a transcript here.
          onCommand() {},
          emit(event) {
            if (current !== call) return;
            if (event.type === 'audio') {
              call.size += event.audio.byteLength;
              if (call.size > 1024000) return close();
              call.events.push({
                type: 'audio',
                data: Buffer.from(event.audio).toString('base64'),
              });
            } else if (event.type === 'error') {
              call.error = event.text;
            } else {
              const last = call.events.at(-1);
              if (last?.type === event.type && !last.final) call.events.pop();
              call.events.push(event);
            }
            if (call.events.length > 512) close();
          },
        });
        call.stream.ready.then(
          () => {
            call.ready = true;
          },
          (error) => {
            call.error = error.message || '语音服务连接失败';
          },
        );
        return { id: call.id };
      } catch {
        close();
        return { error: '语音服务连接失败' };
      }
    }
    const call = current;
    if (!call || call.id !== q.id || !call.stream) return { error: '通话已结束' };
    if (q.op === 'end' || call.error) {
      close();
      return call.error ? { error: call.error } : { ok: true };
    }
    if (q.op !== 'frame' || typeof q.data !== 'string' || q.data.length > 42668)
      return { error: '无效的语音数据' };
    keepAlive(call);
    if (call.ready) {
      const muted = q.muted === '1';
      if (muted !== call.muted) call.stream.mute(muted);
      call.muted = muted;
      if (q.cancel === '1') call.stream.cancel();
      if (q.data && !muted) call.stream.audio(Buffer.from(q.data, 'base64'));
    }
    call.size = 0;
    return { ready: call.ready, events: call.events.splice(0) };
  }
  return { handle, close };
}
module.exports = { phoneVoice };
