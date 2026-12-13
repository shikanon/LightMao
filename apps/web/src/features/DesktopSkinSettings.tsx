import { useCallback, useState, type CSSProperties } from 'react';
import { Check, ImageUp, Paintbrush, Pencil, Plus } from 'lucide-react';
import { builtInLogos, type BuiltInLogo } from '../../../desktop/skin-logo.mjs';
import { LogoMark } from '../components/UI';
import {
  bluePulsePortrait,
  currentAppearance,
  selectedProfile,
  skinArtwork,
  skinArtStyles,
  skinPresets,
  type DesktopAppearance,
  type SkinArtwork,
  type SkinPalette,
  type SkinProfile,
} from '../appearance';
import { hasDesktopActions, saveDesktopAppearance } from '../desktop';
import './desktop-skin-settings.css';

const presetIds = Object.keys(skinPresets) as SkinPalette[];
const artworkIds = presetIds.filter((id) => id !== 'default');
const initialStrength = 76;
const logoNames: Record<BuiltInLogo, string> = {
  'lightmao-silhouette': '剪影猫',
  lightmao: '浅蓝轻喵',
  'lightmao-coral': '珊瑚轻喵',
};

function SkinThumbnail({ profile }: { profile: SkinProfile }) {
  if (profile.artwork === 'none')
    return (
      <span className="skin-thumbnail skin-thumbnail-default" aria-hidden="true">
        <span />
        <span />
      </span>
    );
  if (profile.artwork === 'blue-pulse')
    return (
      <img
        className="skin-thumbnail skin-thumbnail-composite"
        src={bluePulsePortrait}
        style={{ backgroundImage: `url(${skinArtwork['blue-pulse']})` }}
        alt=""
      />
    );
  return (
    <img
      className="skin-thumbnail"
      data-artwork={profile.artwork}
      src={profile.artwork === 'personal' ? profile.image : skinArtwork[profile.artwork]}
      alt=""
    />
  );
}

async function readImage(file: File, kind: 'background' | 'logo') {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 3 * 1048576)
    throw new Error('请选择不超过 3 MB 的 PNG、JPEG 或 WebP 图片。');
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (image.naturalHeight > 4096 || image.naturalWidth > 4096)
      throw new Error('图片的宽和高均不能超过 4096 像素。');
    if (kind === 'logo') {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 256;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('无法生成图标，请重试。');
      const scale = 256 / Math.max(image.naturalWidth, image.naturalHeight);
      const w = image.naturalWidth * scale;
      const h = image.naturalHeight * scale;
      context.imageSmoothingQuality = 'high';
      context.drawImage(image, (256 - w) / 2, (256 - h) / 2, w, h);
      return canvas.toDataURL('image/png');
    }
  } catch (error) {
    if (error instanceof DOMException) throw new Error('图片无法读取，请更换图片。');
    throw error;
  } finally {
    URL.revokeObjectURL(url);
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function DesktopSkinSettings() {
  const [appearance, setAppearance] = useState(currentAppearance);
  const [draft, setDraft] = useState<SkinProfile>();
  const showEditor = useCallback((dialog: HTMLDialogElement | null) => {
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const custom = appearance.custom;

  function edit(change: Partial<SkinProfile>) {
    setDraft((previous) => previous && { ...previous, ...change });
    setSaved(false);
    setError('');
  }

  async function upload(input: HTMLInputElement, kind: 'background' | 'logo') {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    setReading(true);
    setError('');
    setSaved(false);
    try {
      const image = await readImage(file, kind);
      if (kind === 'logo') edit({ logo: 'personal', logoImage: image });
      else edit({ image, artwork: 'personal', opacity: draft?.opacity || initialStrength });
    } catch (error) {
      setError(error instanceof Error ? error.message : '无法读取这张图片。');
    } finally {
      setReading(false);
    }
  }

  async function save(value: DesktopAppearance, showSuccess = false) {
    setError('');
    setSaved(false);
    setBusy(true);
    try {
      const next = await saveDesktopAppearance(value);
      setAppearance(next);
      setDraft(undefined);
      setSaved(showSuccess);
    } catch {
      setError('皮肤保存失败，请检查图片或重试。');
    } finally {
      setBusy(false);
    }
  }

  const locked = busy || reading;
  function openEditor() {
    setError('');
    setSaved(false);
    setDraft(
      custom ?? { ...selectedProfile(appearance), name: '我的皮肤', opacity: initialStrength },
    );
  }

  function cancelEditor() {
    if (locked) return;
    setDraft(undefined);
    setError('');
  }

  return (
    <section className="skin-settings" aria-labelledby="desktop-skin-heading">
      <header className="page-heading">
        <h1 id="desktop-skin-heading">界面皮肤</h1>
        <button
          className="button secondary"
          type="button"
          disabled={locked}
          onClick={openEditor}
          aria-haspopup="dialog"
        >
          <Pencil size={14} aria-hidden="true" />
          {custom ? '编辑专属皮肤' : '自定义皮肤'}
        </button>
      </header>
      <div className="skin-options">
        {presetIds.map((id) => (
          <label className="skin-option" key={id} data-active={appearance.selected === id}>
            <SkinThumbnail profile={skinPresets[id]} />
            <span className="skin-option-name">
              <input
                type="radio"
                name="lightmao-ui-skin"
                checked={appearance.selected === id}
                disabled={locked}
                onChange={() => void save({ selected: id, custom })}
              />
              <LogoMark size={24} profile={skinPresets[id]} />
              <span>{skinPresets[id].name}</span>
              {appearance.selected === id && <Check size={17} aria-hidden="true" />}
            </span>
          </label>
        ))}
        <button
          type="button"
          className="skin-option skin-custom-option"
          data-active={appearance.selected === 'custom'}
          aria-pressed={custom ? appearance.selected === 'custom' : undefined}
          aria-haspopup={!custom || appearance.selected === 'custom' ? 'dialog' : undefined}
          disabled={locked}
          onClick={() =>
            custom && appearance.selected !== 'custom'
              ? void save({ selected: 'custom', custom })
              : openEditor()
          }
        >
          {custom ? (
            <SkinThumbnail profile={custom} />
          ) : (
            <span className="skin-thumbnail skin-thumbnail-personal" aria-hidden="true">
              <Paintbrush size={25} strokeWidth={1.5} />
            </span>
          )}
          <span className="skin-option-name">
            {custom ? (
              <LogoMark size={24} profile={custom} />
            ) : (
              <Plus size={16} aria-hidden="true" />
            )}
            <span>{custom?.name ?? '我的皮肤'}</span>
            {custom && <small>自定义</small>}
            {appearance.selected === 'custom' && <Check size={17} aria-hidden="true" />}
          </span>
        </button>
      </div>
      {draft && (
        <dialog
          ref={showEditor}
          className="skin-dialog"
          aria-labelledby="skin-editor-heading"
          onCancel={(event) => {
            event.preventDefault();
            cancelEditor();
          }}
        >
          <form
            id="skin-editor"
            className="skin-editor"
            aria-labelledby="skin-editor-heading"
            onSubmit={(event) => {
              event.preventDefault();
              if (!locked && draft.name.trim())
                void save({ selected: 'custom', custom: draft }, true);
            }}
          >
            <header className="skin-editor-heading">
              <h2 id="skin-editor-heading">专属皮肤</h2>
            </header>
            <div className="skin-editor-controls">
              <label>
                皮肤名称
                <input
                  value={draft.name}
                  required
                  maxLength={30}
                  disabled={locked}
                  onChange={(event) => edit({ name: event.target.value })}
                />
              </label>
              <div className="skin-material">
                <label>
                  <span id="skin-artwork-label">背景素材</span>
                  <select
                    aria-labelledby="skin-artwork-label"
                    value={draft.artwork}
                    disabled={locked}
                    onChange={(event) => {
                      const artwork = event.target.value as SkinArtwork;
                      edit({
                        artwork,
                        opacity:
                          draft.artwork === 'none' && artwork !== 'none'
                            ? draft.opacity || initialStrength
                            : draft.opacity,
                      });
                    }}
                  >
                    <option value="none">纯色</option>
                    {artworkIds.map((id) => (
                      <option key={id} value={id}>
                        {skinPresets[id].name}
                      </option>
                    ))}
                    {draft.image && <option value="personal">我的图片</option>}
                  </select>
                </label>
                <label className="skin-upload" title="上传背景图片">
                  <ImageUp size={17} aria-hidden="true" />
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    aria-label="选择本地图片"
                    disabled={locked}
                    onChange={(event) => void upload(event.currentTarget, 'background')}
                  />
                </label>
              </div>
              <label>
                <span id="skin-palette-label">界面配色</span>
                <select
                  aria-labelledby="skin-palette-label"
                  value={draft.palette}
                  disabled={locked}
                  onChange={(event) => edit({ palette: event.target.value as SkinPalette })}
                >
                  {presetIds.map((id) => (
                    <option key={id} value={id}>
                      {id === 'moonlit-swordswoman' ? '月下浅蓝' : skinPresets[id].name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="skin-opacity">
                <span>
                  <span id="skin-strength-label">首页背景强度</span>
                  <strong aria-hidden="true">
                    {draft.artwork === 'none' ? 0 : draft.opacity}%
                  </strong>
                </span>
                <input
                  aria-labelledby="skin-strength-label"
                  type="range"
                  min={0}
                  max={100}
                  value={draft.artwork === 'none' ? 0 : draft.opacity}
                  aria-valuetext={`${draft.artwork === 'none' ? 0 : draft.opacity}%`}
                  disabled={locked || draft.artwork === 'none'}
                  onChange={(event) => edit({ opacity: event.target.valueAsNumber })}
                />
              </label>
              <fieldset className="skin-logos" disabled={locked}>
                <legend>自定义 Logo</legend>
                <div className="skin-logo-options">
                  <label title="跟随皮肤">
                    <input
                      type="radio"
                      name="skin-logo"
                      aria-label="跟随皮肤"
                      checked={!draft.logo}
                      onChange={() => edit({ logo: undefined })}
                    />
                    自动
                  </label>
                  {builtInLogos.map((logo) => (
                    <label key={logo} title={logoNames[logo]}>
                      <input
                        type="radio"
                        name="skin-logo"
                        aria-label={logoNames[logo]}
                        checked={draft.logo === logo}
                        onChange={() => edit({ logo })}
                      />
                      <LogoMark size={26} profile={{ ...draft, logo }} />
                    </label>
                  ))}
                  {draft.logoImage && (
                    <label title="我的图标">
                      <input
                        type="radio"
                        name="skin-logo"
                        aria-label="我的图标"
                        checked={draft.logo === 'personal'}
                        onChange={() => edit({ logo: 'personal' })}
                      />
                      <LogoMark size={26} profile={{ ...draft, logo: 'personal' }} />
                    </label>
                  )}
                  <label
                    className="skin-upload"
                    title={draft.logoImage ? '更换 Logo' : '上传 Logo'}
                  >
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      aria-label={draft.logoImage ? '更换 Logo' : '上传 Logo'}
                      onChange={(event) => void upload(event.currentTarget, 'logo')}
                    />
                    <ImageUp size={17} aria-hidden="true" />
                  </label>
                </div>
              </fieldset>
            </div>
            <div className="skin-editor-preview">
              <h3>工作台预览</h3>
              <div className="skin-sample-viewport">
                <div
                  className="skin-sample"
                  data-palette={draft.palette}
                  style={skinArtStyles(draft) as CSSProperties}
                >
                  <div className="skin-sample-bar">
                    <LogoMark size={22} profile={draft} /> LightMao
                  </div>
                  <div className="skin-artwork skin-sample-stage" data-artwork={draft.artwork}>
                    {!hasDesktopActions() && (
                      <div className="skin-sample-welcome">
                        <strong>从一个想法，开始创造。</strong>
                        <p>今天想做些什么？</p>
                      </div>
                    )}
                    <div className="skin-sample-composer">输入任务…</div>
                  </div>
                </div>
              </div>
            </div>
            <footer className="skin-editor-footer">
              {error && (
                <p className="inline-error" role="alert">
                  {error}
                </p>
              )}
              {!error && <small>PNG、JPEG、WebP · 最大 3 MB</small>}
              <button
                type="button"
                className="button secondary"
                disabled={locked}
                onClick={cancelEditor}
              >
                取消
              </button>
              <button className="button primary" disabled={locked || !draft.name.trim()}>
                {busy ? '正在保存…' : '保存并应用'}
              </button>
            </footer>
          </form>
        </dialog>
      )}
      {saved && (
        <p className="skin-saved" role="status">
          专属皮肤已保存并应用。
        </p>
      )}
      {error && !draft && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
