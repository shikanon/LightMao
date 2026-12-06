import { useState, type CSSProperties } from 'react';
import { Paintbrush, ImageUp } from 'lucide-react';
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
import { saveDesktopAppearance } from '../desktop';
import './desktop-skin-settings.css';

const presetIds = Object.keys(skinPresets) as SkinPalette[];
const artworkIds = presetIds.filter((id) => id !== 'default');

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
  const [draft, setDraft] = useState<SkinProfile | undefined>(appearance.custom);
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const custom = appearance.custom ?? { ...selectedProfile(appearance), name: '我的皮肤' };

  function edit(change: Partial<SkinProfile>) {
    setDraft((previous) => ({ ...(previous ?? custom), ...change }));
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
      setDraft(next.custom);
      setSaved(showSuccess);
    } catch {
      setError('皮肤保存失败，请检查图片或重试。');
    } finally {
      setBusy(false);
    }
  }

  const locked = busy || reading;
  const options = [
    ...presetIds.map((id) => ({ id, profile: skinPresets[id] })),
    { id: 'custom' as const, profile: custom },
  ];

  return (
    <section className="skin-settings" aria-labelledby="desktop-skin-heading">
      <header className="page-heading">
        <div>
          <h1 id="desktop-skin-heading">界面皮肤</h1>
          <p>每款皮肤都包含配色和背景。背景保持淡化，让对话与操作清晰可见。</p>
        </div>
      </header>
      <div className="skin-options" role="radiogroup" aria-labelledby="desktop-skin-heading">
        {options.map(({ id, profile }) => (
          <label className="skin-option" key={id}>
            {id === 'custom' && !appearance.custom ? (
              <span className="skin-thumbnail skin-thumbnail-personal" aria-hidden="true">
                <Paintbrush size={25} strokeWidth={1.5} />
              </span>
            ) : (
              <SkinThumbnail profile={profile} />
            )}
            <span className="skin-option-name">
              <input
                type="radio"
                name="lightmao-ui-skin"
                checked={appearance.selected === id}
                disabled={locked}
                onChange={() =>
                  void save({ selected: id, custom: id === 'custom' ? custom : appearance.custom })
                }
              />
              <span>{profile.name}</span>
              {id === 'custom' && <small>专属</small>}
            </span>
          </label>
        ))}
      </div>
      {appearance.selected === 'custom' && draft && (
        <form
          className="skin-editor"
          aria-labelledby="skin-editor-heading"
          onSubmit={(event) => {
            event.preventDefault();
            if (!locked && draft.name.trim())
              void save({ selected: 'custom', custom: draft }, true);
          }}
        >
          <div className="skin-editor-controls">
            <h2 id="skin-editor-heading">专属皮肤</h2>
            <p>调好后保存到当前设备，切换皮肤时会保留这份配置。</p>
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
            <div className="skin-editor-selects">
              <label>
                配色
                <select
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
              <label>
                背景素材
                <select
                  value={draft.artwork}
                  disabled={locked}
                  onChange={(event) => {
                    const artwork = event.target.value as SkinArtwork;
                    edit({
                      artwork,
                      opacity:
                        draft.artwork === 'none' && artwork !== 'none'
                          ? draft.opacity || 22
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
            </div>
            <label className="skin-upload">
              <span>
                <ImageUp size={15} /> 选择本地图片
              </span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                disabled={locked}
                onChange={async (event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (!file) return;
                  setReading(true);
                  setError('');
                  try {
                    const image = await readImage(file);
                    edit({ image, artwork: 'personal', opacity: draft.opacity || 22 });
                  } catch (error) {
                    setError(error instanceof Error ? error.message : '无法读取这张图片。');
                  } finally {
                    setReading(false);
                  }
                }}
              />
            </label>
            <label className="skin-opacity">
              <span>
                背景透明度 <strong>{100 - draft.opacity}%</strong>
              </span>
              <input
                type="range"
                min={70}
                max={100}
                value={100 - draft.opacity}
                aria-valuetext={`${100 - draft.opacity}% 透明`}
                disabled={locked || draft.artwork === 'none'}
                onChange={(event) => edit({ opacity: 100 - Number(event.target.value) })}
              />
            </label>
          </div>
          <div className="skin-editor-preview">
            <span>工作台预览</span>
            <div
              className="skin-artwork skin-sample"
              data-palette={draft.palette}
              data-artwork={draft.artwork}
              style={skinArtStyles(draft) as CSSProperties}
            >
              <div>
                <strong>开始创作</strong>
                <p>今天想做些什么？</p>
              </div>
              <div className="skin-sample-composer">
                输入消息… <span aria-hidden="true">↑</span>
              </div>
            </div>
            <button className="button primary" disabled={locked || !draft.name.trim()}>
              {busy ? '正在保存…' : '保存专属皮肤'}
            </button>
          </div>
        </form>
      )}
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
    </section>
  );
}
