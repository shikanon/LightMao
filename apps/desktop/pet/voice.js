const bridge = window.lightmaoVoice;
const byId = (id) => document.getElementById(id);
const meter = Array.from(byId('levels').children);
const transcript = byId('transcript');
const mic = byId('mute');
let mode = 'chat';
let call;

function updateStatus() {
  const status = !call ? '连接中断'
    : call.muted ? '麦克风已静音'
    : call.sources.size || call.speech ? '轻喵说话中'
    : call.status;
  byId('status').textContent = status;
  byId('status').title = status;
}

function displayLevel(samples) {
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  meter.push(meter.shift());
  byId('levels').append(meter.at(-1));
  meter.at(-1).style.transform = 'scaleY(' + Math.min(1, .18 + peak / 7600) + ')';
}

function clearLevel() {
  for (const bar of meter) bar.style.transform = '';
}

function toggleMic(muted) {
  call.muted = muted;
  const label = muted ? '开启麦克风' : '麦克风静音';
  mic.setAttribute('aria-pressed', String(muted));
  mic.setAttribute('aria-label', label);
  mic.title = label;
  if (call.stream) {
    for (const track of call.stream.getTracks()) track.enabled = !muted;
  }
  clearLevel();
  updateStatus();
}

function interrupt() {
  for (const source of call.sources) {
    source.onended = null;
    source.stop();
    source.disconnect();
  }
  call.sources.clear();
  call.tail = 0;
  if (call.speech) {
    clearTimeout(call.speechTimeout);
    call.speech = undefined;
    window.speechSynthesis.cancel();
  }
  updateStatus();
}

function end() {
  if (!call) return;
  interrupt();
  const previous = call;
  call = undefined;
  bridge.stop();
  previous.input?.disconnect();
  previous.processor?.port.close();
  for (const track of previous.stream?.getTracks() ?? []) track.stop();
  void previous.recorder?.close();
  void previous.player?.close();
  clearLevel();
}

function closeWindow() {
  end();
  window.close();
}

function fail(reason) {
  end();
  for (const id of ['mute', 'cancel', 'transcript']) byId(id).hidden = true;
  byId('retry').hidden = false;
  byId('settings').hidden = false;
  byId('error').hidden = false;
  byId('error').textContent = reason;
  updateStatus();
}

async function listen(session) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: false,
  });
  // The user may change mode or hang up during an OS permission prompt.
  if (session !== call) {
    for (const track of stream.getTracks()) track.stop();
    return;
  }
  session.stream = stream;
  for (const track of stream.getTracks()) {
    track.onended = () => {
      if (call === session) fail('麦克风已断开，请连接后重试。');
    };
  }
  const recorder = session.recorder = new AudioContext({ sampleRate: 16000 });
  await recorder.audioWorklet.addModule('./voice-capture.js');
  if (session !== call) return;
  const input = session.input = recorder.createMediaStreamSource(stream);
  const processor = session.processor = new AudioWorkletNode(recorder, 'voice-capture', {
    numberOfInputs: 1,
    numberOfOutputs: 0,
    channelCount: 1,
    channelCountMode: 'explicit',
  });
  processor.onprocessorerror = () => {
    if (session === call) fail('麦克风录音已中断。');
  };
  processor.port.onmessage = ({ data }) => {
    if (session !== call || session.muted || session.speech) return;
    displayLevel(new Int16Array(data));
    bridge.send(new Uint8Array(data));
  };
  input.connect(processor);
  await recorder.resume();
  if (session !== call) return;
  mic.disabled = false;
  session.status = mode === 'control' ? '等待指令' : '正在聆听';
  updateStatus();
}

async function start(nextMode) {
  if (call && mode === nextMode) return;
  end();
  mode = nextMode;
  const session = call = { status: '正在连接…', sources: new Set(), tail: 0 };
  for (const id of ['chat', 'control']) byId(id).setAttribute('aria-pressed', String(id === mode));
  for (const id of ['mute', 'cancel', 'transcript']) byId(id).hidden = false;
  byId('error').hidden = true;
  byId('retry').hidden = true;
  byId('settings').hidden = true;
  byId('user').textContent = '';
  byId('assistant').textContent = '';
  transcript.dataset.example = mode === 'control' ? '试试说「向下滚动」' : '想聊点什么？';
  mic.disabled = true;
  toggleMic(false);
  try {
    await bridge.start(mode);
  } catch (error) {
    if (call === session)
      fail(error.message.replace(/^Error invoking remote method .+?: (Error: )?/, '') || '无法连接语音服务。');
    return;
  }
  if (session !== call) return;
  session.status = '正在打开麦克风…';
  updateStatus();
  try {
    await listen(session);
  } catch (error) {
    if (session === call) {
      fail(error.name === 'NotAllowedError' ? '请在系统隐私设置中允许 LightMao 使用麦克风。'
        : error.name === 'NotFoundError' ? '没有找到麦克风，请连接后重试。'
        : '无法启动录音，请检查麦克风后重试。');
    }
  }
}

function play(samples) {
  if (!samples?.byteLength || samples.byteLength % 2 !== 0) return;
  const session = call;
  const player = session.player ??= new AudioContext({ latencyHint: 'interactive' });
  const pcm = new Int16Array(samples.buffer, samples.byteOffset, samples.byteLength / 2);
  const buffer = player.createBuffer(1, pcm.length, 24000);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
  const source = player.createBufferSource();
  source.buffer = buffer;
  source.connect(player.destination);
  session.sources.add(source);
  source.onended = () => {
    source.disconnect();
    session.sources.delete(source);
    if (call === session && !session.sources.size) updateStatus();
  };
  const at = session.tail >= player.currentTime ? session.tail : player.currentTime + .04;
  session.tail = at + buffer.duration;
  source.start(at);
  updateStatus();
}

function speak(text) {
  if (!window.speechSynthesis || !text) return;
  interrupt();
  const session = call;
  // Window labels are local data. Only a voice installed on this device may
  // read them. Fall back to a generic cue while voices are still loading.
  const voice = window.speechSynthesis.getVoices().find(v => v.localService && /^zh[-_](CN|Hans)/i.test(v.lang));
  const phrase = voice ? Array.from(text).slice(0, 48).join('') :
    ['请查看提示', '请查看结果'].includes(text) ? text : '操作完成';
  const utterance = new SpeechSynthesisUtterance(phrase);
  if (voice) utterance.voice = voice;
  utterance.lang = 'zh-CN';
  utterance.rate = 1.25;
  session.speech = utterance;
  utterance.onend = utterance.onerror = () => {
    if (session.speech !== utterance) return;
    clearTimeout(session.speechTimeout);
    session.speech = undefined;
    updateStatus();
  };
  // Avoid feeding spoken feedback back into command recognition. Resume even
  // on devices where the local synthesis engine never fires onend.
  const expires = () => {
    if (call === session && session.speech === utterance) interrupt();
  };
  session.speechTimeout = setTimeout(expires, 2000);
  utterance.onstart = () => {
    if (session.speech !== utterance) return;
    clearTimeout(session.speechTimeout);
    session.speechTimeout = setTimeout(expires, Math.max(2000, phrase.length * 300));
  };
  updateStatus();
  window.speechSynthesis.speak(utterance);
}

bridge.onEvent(({ type, text, audio, final }) => {
  if (!call) return;
  switch (type) {
    case 'status':
      call.status = text;
      updateStatus();
      break;
    case 'user':
      byId('user').textContent = text;
      if (!call.answered) byId('assistant').textContent = '';
      transcript.scrollTop = transcript.scrollHeight;
      break;
    case 'action':
    case 'assistant':
      if (type === 'action') {
        call.status = final ? '等待指令' : '操作中';
        updateStatus();
      }
      call.answered = true;
      byId('assistant').textContent = text;
      transcript.scrollTop = transcript.scrollHeight;
      break;
    case 'interrupt':
      call.answered = false;
      interrupt();
      break;
    case 'error': fail(text); break;
    case 'audio': play(audio); break;
    case 'speak': speak(text); break;
  }
});
bridge.onOpen((nextMode, toggle) => {
  if (toggle && call && mode === nextMode) closeWindow();
  else void start(nextMode);
});
byId('chat').onclick = () => start('chat');
byId('control').onclick = () => start('control');
mic.onclick = () => {
  toggleMic(!call.muted);
  bridge.mute(call.muted);
};
byId('cancel').onclick = () => {
  interrupt();
  bridge.cancel();
};
byId('retry').onclick = () => start(mode);
byId('settings').onclick = () => bridge.settings();
byId('stop').onclick = byId('close').onclick = closeWindow;
window.addEventListener('pagehide', end);
