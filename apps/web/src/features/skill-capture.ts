import {
  recordingLimits as limits,
  type RecordingStep,
} from '../../../../packages/shared/skill-recording';

export function recordingTime(atMs: number) {
  return [Math.floor(atMs / 60000), Math.floor(atMs / 1000) % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

// Preserve explicit marks first. Thin the densest stretches of automatic frames,
// keeping the start and outcome when space allows.
export function retainStep(steps: RecordingStep[], next: RecordingStep) {
  if (steps.length < limits.frames) return [...steps, next];
  const all = [...steps, next];
  let best = Infinity,
    victim = -1;
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].marked) continue;
    const distance = i === 0 ? Infinity : all[i + 1].atMs - all[i - 1].atMs;
    if (victim < 0 || distance < best) {
      victim = i;
      best = distance;
    }
  }
  return victim < 0 ? steps : all.filter((_, i) => i !== victim);
}

export function changedFrame(before: Uint8ClampedArray | undefined, after: Uint8ClampedArray) {
  if (!before) return true;
  let changed = 0;
  for (let i = 0; i < after.length; i += 4) {
    const diff =
      Math.abs(before[i] - after[i]) +
      Math.abs(before[i + 1] - after[i + 1]) +
      Math.abs(before[i + 2] - after[i + 2]);
    if (diff > 48) changed++;
  }
  return changed >= (after.length / 4) * 0.006;
}

function encodeFrame(video: HTMLVideoElement, canvas: HTMLCanvasElement) {
  let scale = Math.min(1, 1024 / Math.max(video.videoWidth, video.videoHeight));
  for (const quality of [0.83, 0.68, 0.56, 0.46, 0.4]) {
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    canvas.getContext('2d')!.drawImage(video, 0, 0, canvas.width, canvas.height);
    const image = canvas.toDataURL('image/jpeg', quality);
    if (image.startsWith('data:image/jpeg;base64,') && image.length <= limits.imageChars)
      return image;
    scale *= 0.84;
  }
  throw Error('画面过于复杂，请尝试只录制一个窗口。');
}

type Action = 'pause' | 'resume' | 'mark' | 'stop';
export type RecordingState = { atMs: number; paused: boolean; count: number; marks: number };
type Callbacks = {
  voiceTicket(signal: AbortSignal): Promise<string>;
  update(value: RecordingState): void;
  notice(message: string): void;
  narration(message: string): void;
  stopping(): void;
  review(steps: RecordingStep[], reason?: string): void;
};

// One controller owns the browser stream and desktop panel for its entire lifetime.
// No screenshots enter storage, session transcripts, or API requests here.
export class SkillCapture {
  private readonly bridge = window.lightmaoDesktop?.skillRecording;
  private readonly video = document.createElement('video');
  private readonly canvas = document.createElement('canvas');
  private readonly sample = document.createElement('canvas');
  private readonly controller = new AbortController();
  private readonly cleanup: (() => void)[] = [];
  private stream?: MediaStream;
  private timer?: number;
  private started = 0;
  private paused = false;
  private stopped = false;
  private stopReason?: string;
  private steps: RecordingStep[] = [];
  private last?: Uint8ClampedArray;
  constructor(private events: Callbacks) {}

  async start(voice: boolean) {
    const { signal } = this.controller;
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    if (signal.aborted) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    this.stream = stream;
    this.started = performance.now();
    const track = stream.getVideoTracks()[0];
    if (!track || track.readyState === 'ended') throw Error('未能读取共享画面，请重新选择窗口。');
    track.onended = () => this.action('stop');
    this.sample.width = 96;
    this.sample.height = 54;
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.srcObject = stream;
    if (this.bridge) this.cleanup.push(this.bridge.onAction(this.action));
    let deadline: number | undefined;
    try {
      await Promise.race([
        Promise.all([this.bridge?.show(false), this.video.play()]),
        new Promise<never>((_, reject) => {
          deadline = window.setTimeout(() => reject(Error('读取共享窗口超时')), 15000);
        }),
      ]);
    } catch (error) {
      if (!this.stopped) throw error;
    } finally {
      window.clearTimeout(deadline);
    }
    if (this.stopped) return;
    this.timer = window.setInterval(this.tick, 500);
    this.tick();
    if (voice && this.bridge) {
      this.cleanup.push(
        this.bridge.onNarration((value) => {
          if (value.type === 'text')
            this.events.narration('[' + recordingTime(this.elapsed()) + '] ' + value.text);
          else
            this.events.notice(
              value.type === 'ready' ? '麦克风已开启，可以边操作边讲解。' : value.text,
            );
        }),
      );
      this.events.notice('正在连接讲解转写，麦克风开启后再说话。');
      try {
        const ticket = await this.events.voiceTicket(signal);
        if (!this.stopped) await this.bridge.narrate(ticket);
      } catch {
        if (!this.stopped) this.events.notice('讲解转写未能启动。录制仍在进行，结束后可补充文字。');
      }
    }
  }

  private elapsed() {
    return Math.min(limits.durationMs, Math.max(0, Math.round(performance.now() - this.started)));
  }
  private snapshot(marked: boolean) {
    if (
      this.paused ||
      this.video.readyState < 2 ||
      !this.video.videoWidth ||
      this.stream?.getVideoTracks()[0]?.muted
    )
      return;
    const ctx = this.sample.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(this.video, 0, 0, this.sample.width, this.sample.height);
    const sample = ctx.getImageData(0, 0, this.sample.width, this.sample.height).data;
    const changed = changedFrame(this.last, sample);
    if (!changed && !marked) return;
    // A deliberate mark may identify a change too small for the thumbnail threshold.
    const step = { atMs: this.elapsed(), image: encodeFrame(this.video, this.canvas), marked };
    if (!changed && marked && this.steps.length && !this.steps.at(-1)!.marked) this.steps.pop();
    this.steps = retainStep(this.steps, step);
    this.last = sample;
  }
  private tick = () => {
    if (this.stopped) return;
    if (this.elapsed() >= limits.durationMs) {
      this.stopReason = '已达到 30 分钟，录制自动结束。';
      return this.action('stop');
    }
    try {
      this.snapshot(false);
    } catch {
      this.events.notice('读取画面失败，请检查共享窗口。');
    }
    this.update();
  };
  private update() {
    this.events.update({
      atMs: this.elapsed(),
      paused: this.paused,
      count: this.steps.length,
      marks: this.steps.filter((s) => s.marked).length,
    });
  }

  action = (value: Action): void => {
    if (this.stopped) return;
    if (value === 'stop') {
      this.stopped = true;
      this.events.stopping();
      try {
        this.snapshot(false);
      } catch {
        this.stopReason = '末帧读取失败，已保留之前的画面。';
      }
      this.releaseStream();
      void this.finish();
      return;
    }
    if (value === 'mark') {
      try {
        this.snapshot(true);
        if (this.steps.filter((step) => step.marked).length >= limits.frames) {
          this.stopReason = '已标记 ' + limits.frames + ' 步，录制自动结束。';
          return this.action('stop');
        }
      } catch {
        this.events.notice('标记失败，请在结束后补充说明。');
      }
    } else {
      this.paused = value === 'pause';
      for (const track of this.stream?.getVideoTracks() || []) track.enabled = !this.paused;
      void this.bridge?.show(this.paused).catch(() => this.action('stop'));
    }
    this.update();
  };

  private releaseStream() {
    window.clearInterval(this.timer);
    this.stream?.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
    this.video.srcObject = null;
  }
  private async finish() {
    try {
      await this.bridge?.hide();
    } catch {
      this.stopReason = '悬浮窗已断开，请检查最后一句讲解。';
    }
    this.cleanup.splice(0).forEach((remove) => remove());
    if (!this.controller.signal.aborted) this.events.review(this.steps, this.stopReason);
  }
  discard() {
    this.stopped = true;
    this.controller.abort();
    this.releaseStream();
    this.cleanup.splice(0).forEach((remove) => remove());
    this.steps = [];
    void this.bridge?.hide(true).catch(() => {});
  }
}
