const WebSocket = require('ws');

function voiceFailure(code) {
  if ([401, 403, 4401].includes(code)) return '请先登录 LightMao，再重新连接语音。';
  if ([404, 503, 4503].includes(code)) return '语音服务暂不可用，请联系管理员。';
  if ([429, 4429].includes(code)) return '语音服务繁忙或额度不足，请稍后重试。';
  return '语音连接中断，请检查网络后重试。';
}

function connectVoice({ mode, apiBase, ticket, emit, onCommand, Socket = WebSocket }) {
  if (!['chat', 'control'].includes(mode)) throw Error('请选择语音模式');
  const url = new URL('/api/voice/realtime', apiBase);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new Socket(url.href, {
    headers: { Authorization: 'Bearer ' + ticket }, handshakeTimeout: 10000, maxPayload: 2 ** 20,
    perMessageDeflate: false,
  });
  const chat = mode === 'chat';
  const { promise: ready, resolve, reject } = Promise.withResolvers();
  let online = false, closed = false, assistant = '', replying = false, mutedResponse = false;
  const delivered = new Set();
  let inputId;
  function remember(id) {
    if (!id) return;
    delivered.add(id);
    if (delivered.size > 256) delivered.delete(delivered.values().next().value);
  }
  function discard() {
    discardInput = true;
    remember(inputId);
  }
  let muted = false, discardInput = false;
  const deadline = setTimeout(() => close('连接超时，请检查网络后重试。'), 14000);
  function close(error) {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    if (!online) reject(Error(error || '已结束语音'));
    if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
    else if (socket.readyState === WebSocket.OPEN) socket.close();
    if (online && error) emit({ type: 'error', text: error });
  }
  function send(payload) {
    if (closed || socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 256000) return close('语音网络延迟过高，请重新连接。');
    socket.send(payload);
  }
  function interrupt(cancel) {
    mutedResponse = true;
    emit({ type: 'interrupt' });
    if (cancel && replying) send('cancel');
    replying = false;
  }
  const status = text => emit({ type: 'status', text });
  socket.on('unexpected-response', (_, response) => {
    response.destroy();
    close(voiceFailure(response.statusCode));
  });
  socket.on('error', () => close(voiceFailure()));
  socket.on('close', code => close(voiceFailure(code)));
  socket.on('message', packet => {
    if (closed) return;
    let event;
    try { event = JSON.parse(packet.toString()); } catch { return close(voiceFailure()); }
    if (!event?.type) return;
    switch (event.type) {
      case 'session.updated':
        clearTimeout(deadline);
        online = true;
        resolve();
        status('正在听');
        break;
      case 'input_audio_buffer.speech_started':
        // Server VAD automatically cancels active Omni responses on new speech.
        inputId = event.item_id;
        discardInput = muted;
        if (muted) remember(inputId);
        interrupt(false);
        status('正在听');
        break;
      case 'input_audio_buffer.speech_stopped':
        status(chat ? '思考中' : '识别中');
        break;
      case 'conversation.item.input_audio_transcription.text':
      case 'conversation.item.input_audio_transcription.delta':
        if (muted || discardInput || delivered.has(event.item_id)) break;
        emit({ type: 'user', text: (event.text || '') + (event.stash || event.delta || ''), final: false });
        break;
      case 'conversation.item.input_audio_transcription.completed': {
        const text = typeof event.transcript === 'string' && event.transcript.trim();
        const id = event.item_id || event.event_id;
        if (!online || !text || !id || delivered.has(id)) break;
        remember(id);
        if (muted || discardInput) break;
        emit({ type: 'user', text, final: true });
        if (!chat) onCommand(text);
        break;
      }
      case 'conversation.item.input_audio_transcription.failed':
        status('没听清，请再说一遍');
        break;
      case 'response.created':
        // The user can interrupt between the end of speech and the first
        // response packet. A late response must not restart playback.
        mutedResponse = discardInput;
        replying = true;
        assistant = '';
        if (mutedResponse) interrupt(true);
        break;
      case 'response.audio_transcript.delta':
        if (chat && !mutedResponse) {
          assistant += event.delta || '';
          emit({ type: 'assistant', text: assistant, final: false });
        }
        break;
      case 'response.audio_transcript.done':
        if (chat && !mutedResponse)
          emit({ type: 'assistant', text: event.transcript || assistant, final: true });
        break;
      case 'response.audio.delta':
        if (chat && !mutedResponse && typeof event.delta === 'string')
          emit({ type: 'audio', audio: new Uint8Array(Buffer.from(event.delta, 'base64')) });
        break;
      case 'response.done':
        replying = false;
        if (!mutedResponse) status('正在听');
        break;
      case 'error':
        if (mutedResponse && event.cancelled) break;
        close(voiceFailure());
        break;
    }
  });
  return {
    ready,
    close: () => close(),
    cancel: () => {
      discard();
      interrupt(true);
      status('正在听');
    },
    mute(value) {
      muted = value;
      if (value) {
        discard();
        // ASR does not implement input_audio_buffer.clear. End the active VAD
        // utterance with silence and discard its final transcript, even if late.
        if (chat) send('clear');
        else if (inputId) send(Buffer.alloc(19200));
      }
    },
    audio(bytes) {
      if (!online || closed || muted || !(bytes instanceof Uint8Array) ||
          !bytes.length || bytes.length % 2 || bytes.length > 32000) return;
      send(bytes);
    },
  };
}

module.exports = { connectVoice, voiceFailure };
