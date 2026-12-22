// Only the recorder has a preload. The source window runs project content without IPC.
const { contextBridge, ipcRenderer } = require('electron');
if (process.isMainFrame) {
  let recorder, finishSilent;
  contextBridge.exposeInMainWorld('previewExport', {
    stop() {
      finishSilent?.();
      if (recorder?.state === 'recording') recorder.stop();
    },
    async start({ width, height, seconds, audio, separateVideo }) {
      if (separateVideo && !audio) {
        ipcRenderer.send('preview-export:started');
        return new Promise(resolve => {
          finishSilent = resolve;
          setTimeout(resolve, seconds * 1000);
        });
      }
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { width: { max: width }, height: { max: height }, frameRate: { max: 30 } },
        audio: audio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
      });
      try {
        if (stream.getVideoTracks()[0]?.getSettings().displaySurface !== 'browser' ||
            stream.getAudioTracks().length !== Number(audio)) throw Error('预览音视频轨道不可用');
        const tracks = separateVideo ? new MediaStream(stream.getAudioTracks()) : stream;
        recorder = new MediaRecorder(tracks, {
          mimeType: separateVideo ? 'audio/webm;codecs=opus'
            : audio ? 'video/webm;codecs=vp8,opus' : 'video/webm;codecs=vp8',
          videoBitsPerSecond: 5500000, audioBitsPerSecond: 128000,
        });
        let pending = Promise.resolve();
        await new Promise((resolve, reject) => {
          recorder.ondataavailable = ({ data }) => {
            if (data.size) pending = pending.then(async () => {
              await ipcRenderer.invoke('preview-export:chunk', await data.arrayBuffer());
            }).catch(reject);
          };
          recorder.onstop = resolve;
          recorder.onerror = () => reject(Error('视频编码失败'));
          stream.getVideoTracks()[0].onended = () => reject(Error('预览画面已中断'));
          recorder.start(500);
          ipcRenderer.send('preview-export:started');
          setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, seconds * 1000);
        });
        await pending;
      } finally {
        stream.getTracks().forEach(track => track.stop());
      }
    },
  });
}
