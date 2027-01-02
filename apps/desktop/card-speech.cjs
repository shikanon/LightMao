const { connectVoice } = require('./voice-realtime.cjs');

// Keep microphone bytes in native/main only. This is a single, finite dictation,
// never a desktop control command or a continuous listening session.
function cardSpeech(apiBase, emit, connect = connectVoice) {
  let call;
  function close() {
    const c = call;
    call = undefined;
    if (!c) return;
    clearTimeout(c.timer);
    clearTimeout(c.frame);
    c.stream?.close();
    c.pcm.fill(0);
  }
  function finish(c, text = '') {
    if (c !== call) return;
    close();
    emit({ type: 'transcript', turn: c.turn, text });
  }
  function begin({ turn, pcm }) {
    if (
      call ||
      !Number.isSafeInteger(turn) ||
      turn < 1 ||
      turn > 0xffffffff ||
      typeof pcm !== 'string' ||
      pcm.length > 341336
    )
      return false;
    const bytes = Buffer.from(pcm, 'base64');
    if (
      bytes.length < 9600 ||
      bytes.length > 256000 ||
      bytes.length % 2 ||
      bytes.toString('base64') !== pcm
    )
      return false;
    const c = { turn, pcm: bytes, finals: [], waiting: 0, last: 0 };
    call = c;
    c.timer = setTimeout(() => finish(c), 13000);
    emit({ type: 'speech', turn });
    return true;
  }
  function start(turn, ticket) {
    const c = call;
    if (!c || c.turn !== turn || c.stream) return;
    clearTimeout(c.timer);
    if (!/^[\w-]{43}$/.test(ticket)) return finish(c);
    c.timer = setTimeout(() => finish(c), 31000);
    try {
      c.stream = connect({
        mode: 'control',
        apiBase,
        ticket,
        onCommand() {}, // Never forward dictation to a desktop action.
        emit(event) {
          if (call !== c) return;
          if (event.type === 'error') return finish(c);
          if (event.type === 'interrupt') c.waiting++;
          if (event.type === 'user') {
            c.last = Date.now();
            if (!event.final) return;
            c.waiting = Math.max(0, c.waiting - 1);
            c.finals.push(event.text.trim());
            if (c.finals.join('').length > 512) finish(c);
          }
        },
      });
      c.stream.ready
        .then(() => {
          if (call !== c) return;
          let offset = 0;
          const flush = () => {
            if (call !== c) return;
            if (offset < c.pcm.length + 22400) {
              // Feed 100 ms real-time blocks plus 700 ms for server VAD.
              const chunk =
                offset < c.pcm.length ? c.pcm.subarray(offset, offset + 3200) : Buffer.alloc(3200);
              offset += chunk.length;
              c.stream.audio(chunk);
            } else {
              c.doneAt ??= Date.now();
              if (c.finals.length && !c.waiting && Date.now() - Math.max(c.doneAt, c.last) >= 1000)
                return finish(c, c.finals.join(''));
              if (Date.now() - c.doneAt > 6000) return finish(c);
            }
            if (call === c) c.frame = setTimeout(flush, 100);
          };
          flush();
        })
        .catch(() => finish(c));
    } catch {
      finish(c);
    }
  }
  return { begin, start, close };
}

module.exports = { cardSpeech };
