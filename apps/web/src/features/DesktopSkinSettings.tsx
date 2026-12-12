import { useState, type CSSProperties } from 'react';
import { ImageUp, Paintbrush } from 'lucide-react';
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
import { isWindowsDesktop, saveDesktopAppearance } from '../desktop';
import './desktop-skin-settings.css';

const presetIds = Object.keys(skinPresets) as SkinPalette[];
const artworkIds = presetIds.filter((id) => id !== 'default');
const initialStrength = 76;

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

async function readImage(file: File) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 3 * 1048576)
    throw new Error('请选择不超过 3 MB 的 PNG、JPEG 或 WebP 图片。');
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (image.naturalHeight > 4096 || image.naturalWidth > 4096)
      throw new Error('图片的宽和高均不能超过 4096 像素。');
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
  const [draft, setDraft] = useState(() =>
    appearance.selected === 'custom' ? appearance.custom : undefined,
  );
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

  async function save(value: DesktopAppearance, showSuccess = false) {
    setError('');
    setSaved(false);
    setBusy(true);
    try {
      const next = await saveDesktopAppearance(value);
      setAppearance(next);
      setDraft(next.selected === 'custom' ? next.custom : undefined);
      setSaved(showSuccess);
    } catch {
      setError('皮肤保存失败，请检查图片或重试。');
    } finally {
      setBusy(false);
    }
  }

  const locked = busy || reading;
  function toggleCustom() {
    if (custom && appearance.selected !== 'custom') {
      void save({ selected: 'custom', custom });
    } else {
      setDraft(
        draft
          ? undefined
          : (custom ?? {
              ...selectedProfile(appearance),
              name: '我的皮肤',
              opacity: initialStrength,
            }),
      );
      setSaved(false);
      setError('');
    }
  }

  return (
    <section className="skin-settings" aria-labelledby="desktop-skin-heading">
      <header className="page-heading">
        <div>
          <h1 id="desktop-skin-heading">界面皮肤</h1>
          <p>配色、背景和应用图标会随皮肤切换。对话时背景会淡化，方便阅读。</p>
        </div>
      </header>
      <div className="skin-options">
        {presetIds.map((id) => (
          <label className="skin-option" key={id}>
            <SkinThumbnail profile={skinPresets[id]} />
            <span className="skin-option-name">
              <input
                type="radio"
                name="lightmao-ui-skin"
                checked={appearance.selected === id}
                disabled={locked}
                onChange={() => void save({ selected: id, custom })}
              />
              <span>{skinPresets[id].name}</span>
            </span>
          </label>
        ))}
        <button
          type="button"
          className="skin-option skin-custom-option"
          data-active={appearance.selected === 'custom'}
          aria-expanded={!!draft}
          aria-controls={draft ? 'skin-editor' : undefined}
          disabled={locked}
          onClick={toggleCustom}
        >
          {custom?.artwork === 'personal' ? (
            <SkinThumbnail profile={custom} />
          ) : (
            <span className="skin-thumbnail skin-thumbnail-personal" aria-hidden="true">
              <Paintbrush size={25} strokeWidth={1.5} />
            </span>
          )}
          <span className="skin-option-name">
            <span>{custom?.name ?? '我的皮肤'}</span>
            {appearance.selected === 'custom' && <small>使用中</small>}
          </span>
        </button>
      </div>
      {draft && (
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
              <div className="skin-upload-row">
                <label className="skin-upload">
                  <span>
                    <ImageUp size={15} /> 选择本地图片
                  </span>
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    disabled={locked}
                    aria-describedby="skin-image-note"
                    onChange={async (event) => {
                      const file = event.currentTarget.files?.[0];
                      event.currentTarget.value = '';
                      if (!file) return;
                      setReading(true);
                      setError('');
                      try {
                        const image = await readImage(file);
                        edit({
                          image,
                          artwork: 'personal',
                          opacity: draft.opacity || initialStrength,
                        });
                      } catch (error) {
                        setError(error instanceof Error ? error.message : '无法读取这张图片。');
                      } finally {
                        setReading(false);
                      }
                    }}
                  />
                </label>
                <span id="skin-image-note">
                  {draft.artwork === 'personal' ? '已载入本地图片' : 'PNG、JPEG、WebP · 最大 3 MB'}
                </span>
              </div>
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
                <strong aria-hidden="true">{draft.artwork === 'none' ? 0 : draft.opacity}%</strong>
              </span>
              <input
                aria-labelledby="skin-strength-label"
                aria-describedby="skin-strength-note"
                type="range"
                min={0}
                max={100}
                value={draft.artwork === 'none' ? 0 : draft.opacity}
                aria-valuetext={`${draft.artwork === 'none' ? 0 : draft.opacity}%`}
                disabled={locked || draft.artwork === 'none'}
                onChange={(event) => edit({ opacity: event.target.valueAsNumber })}
              />
              <small id="skin-strength-note">对话页自动减弱背景，让正文更清楚。</small>
            </label>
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
                  <LogoMark size={16} profile={draft} /> LightMao
                </div>
                <div className="skin-artwork skin-sample-stage" data-artwork={draft.artwork}>
                  {!isWindowsDesktop() && (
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
            {saved && (
              <p className="skin-saved" role="status">
                专属皮肤已保存并应用。
              </p>
            )}
            <button className="button primary" disabled={locked || !draft.name.trim()}>
              {busy ? '正在保存…' : '保存专属皮肤'}
            </button>
          </footer>
        </form>
      )}
      {error && !draft && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
