import { useEffect, useState } from 'react';
import { AudioLines, Check, KeyRound, Keyboard, Monitor, X } from 'lucide-react';
import { Toggle } from '../components/UI';
import {
  desktopPetStatus, onDesktopPetChange, updateDesktopPet,
  type DesktopPetStatus, type VoiceSettings,
} from '../desktop';
import './desktop-pet-settings.css';

export function DesktopPetSettings() {
  const desktop = window.lightmaoDesktop;
  const [pet, setPet] = useState<DesktopPetStatus>();
  const [voice, setVoice] = useState<VoiceSettings>();
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    void desktopPetStatus().then(setPet).catch(() => setError('无法读取桌宠设置'));
    void desktop?.voiceSettings?.().then(setVoice).catch(() => setError('无法读取语音设置'));
    return onDesktopPetChange(setPet);
  }, [desktop]);
  const change = async (operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^Error invoking remote method .+?: (Error: )?/, '') : '设置未保存');
    } finally { setBusy(false); }
  };
  const save = (input: { key?: string | null; shortcut?: boolean }) => change(async () => {
    setVoice(await desktop!.voiceSettings!(input));
    setKey('');
    setEditing(false);
  });
  return (
    <section className="desktop-pet-settings" aria-labelledby="desktop-pet-heading">
      <div className="pet-preview-card">
        <span className="pet-portrait" role="img" aria-label="轻喵坐姿" />
        <div>
          <h1 id="desktop-pet-heading">轻喵</h1>
          <span>显示桌面宠物</span>
        </div>
        <Toggle label="显示桌面宠物" checked={!!pet?.enabled} disabled={!pet || busy}
          onChange={() => change(async () => setPet(await updateDesktopPet({ enabled: !pet?.enabled })))} />
      </div>
      {voice && <>
        <h2>实时语音</h2>
        <div className="pet-voice-actions">
          {(['chat', 'control'] as const).map(mode => {
            const chat = mode === 'chat';
            const Icon = chat ? AudioLines : Monitor;
            return (
              <button key={mode} type="button" disabled={busy || !voice.configured}
                onClick={() => change(async () => { await desktop?.openVoice?.(mode); })}>
                <Icon size={20} />
                <strong>{chat ? '语音聊天' : '操作电脑'}</strong>
                <span>{chat ? '和轻喵说说话' : '试试说「打开计算器」'}</span>
              </button>
            );
          })}
        </div>
        <p className="pet-voice-note">开启时，麦克风音频会发送至阿里云百炼（北京）。操作电脑时，复杂指令由当前会话的 Agent 执行。</p>
        <div className="pet-voice-row">
          <Keyboard size={17} />
          <span>语音操作快捷键</span>
          <kbd>{voice.mac ? '⌘ ⇧ Space' : 'Ctrl + Shift + Space'}</kbd>
          <Toggle label="语音操作快捷键" checked={voice.shortcut} disabled={busy || !voice.configured}
            onChange={() => save({ shortcut: !voice.shortcut })} />
        </div>
        <div className="pet-voice-row">
          <KeyRound size={17} />
          <span>百炼 API Key</span>
          {voice.configured && <>
            <small><Check size={14}/> 已保存在本机</small>
            <button className="text-button" onClick={() => { setKey(''); setEditing(!editing); }}>
              {editing ? '取消' : '管理'}
            </button>
          </>}
        </div>
        {(!voice.configured || editing) && (
          <form className="pet-voice-key" onSubmit={e => { e.preventDefault(); void save({ key: key.trim() }); }}>
            <input className="input" type="password" autoComplete="off" spellCheck={false} maxLength={1027}
              aria-label="百炼 API Key" placeholder={voice.configured ? '输入新密钥' : '输入北京地域 API Key'}
              value={key} onChange={e => setKey(e.target.value)} />
            {voice.configured && !key ?
              <button type="button" className="button secondary" disabled={busy} onClick={() => save({ key: null })}>
                <X size={14}/> 移除密钥
              </button> :
              <button className="button primary" disabled={busy || !key.trim()}>保存</button>}
          </form>
        )}
      </>}
      {error && <p className="inline-error" role="alert">{error}</p>}
    </section>
  );
}
