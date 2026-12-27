const WebSocket = require('ws');
const { randomUUID } = require('node:crypto');

const models = { chat: 'qwen3.5-omni-flash-realtime', control: 'qwen3-asr-flash-realtime' };

function configuration(mode) {
  const chat = mode === 'chat';
  return {
    modalities: chat ? ['text', 'audio'] : ['text'],
    input_audio_format: 'pcm',
    input_audio_transcription: chat ? { model: models.control } : { language: 'zh' },
    turn_detection: { type: 'server_vad', threshold: chat ? 0.5 : 0, silence_duration_ms: 500 },
    ...(chat ? {
      output_audio_format: 'pcm', voice: 'Tina',
      instructions: '你是 LightMao 的桌面宠物轻喵。用用户的语言自然地聊天，回答简短、亲切，不读 Markdown。你在聊天模式，看不到屏幕，也不能操作电脑。若用户想让你执行操作，提醒对方切换到“操作电脑”。',
    } : { sample_rate: 16000 }),
  };
}

// Never forward request headers, provider diagnostics or raw service events to the renderer.
function failure(code) {
  if (/401|403|authentication|invalidapi|unauthorized|accessdenied/i.test(code))
    return '无法使用此密钥，请检查百炼北京地域的 API Key 和模型权限。';
  if (/quota|balance|arrear|429|rate.?limit|throttl/i.test(code))
    return '语音服务额度不足或请求过于频繁，请检查百炼用量。';
  return '语音连接中断，请检查网络后重试。';
}

function connectVoice({ mode, key, emit, onCommand, Socket = WebSocket }) {
  if (!Object.hasOwn(models, mode)) throw Error('请选择语音模式');
  const socket = new Socket('wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=' + models[mode], {
    headers: { Authorization: 'Bearer ' + key }, handshakeTimeout: 10000, maxPayload: 2 ** 20,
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
  function send(type, payload) {
    if (closed || socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 256000) return close('语音网络延迟过高，请重新连接。');
    socket.send(JSON.stringify({ event_id: randomUUID(), type, ...payload }));
  }
  function interrupt(cancel) {
    mutedResponse = true;
    emit({ type: 'interrupt' });
    if (cancel && replying) send('response.cancel');
    replying = false;
  }
  const status = text => emit({ type: 'status', text });
  socket.on('error', error => close(failure(error.message)));
  socket.on('close', () => close(failure('')));
  socket.on('message', packet => {
    if (closed) return;
    let event;
    try { event = JSON.parse(packet.toString()); } catch { return close(failure('')); }
    if (!event?.type) return;
    switch (event.type) {
      case 'session.created':
        send('session.update', { session: configuration(mode) });
        break;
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
        if (event.response?.status === 'failed') close(failure(event.response.status_details?.error?.code));
        else if (!mutedResponse) status('正在听');
        break;
      case 'error':
        if (mutedResponse && /no active response|cancel.*not active/i.test(event.error?.message)) break;
        close(failure(event.error?.code));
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
        if (chat) send('input_audio_buffer.clear');
        else if (inputId) send('input_audio_buffer.append', { audio: Buffer.alloc(19200).toString('base64') });
      }
    },
    audio(bytes) {
      if (!online || closed || muted || !(bytes instanceof Uint8Array) ||
          !bytes.length || bytes.length % 2 || bytes.length > 32000) return;
      send('input_audio_buffer.append', { audio: Buffer.from(bytes).toString('base64') });
    },
  };
}

module.exports = { connectVoice, models };
