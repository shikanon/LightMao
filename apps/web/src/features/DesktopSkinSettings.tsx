import { useState } from 'react';
import {
  hasWorkspaceBackground,
  setDesktopSkin,
  setWorkspaceBackground,
  type DesktopSkin,
  type WorkspaceBackground,
} from '../desktop';
import peachLight from '../assets/themes/peach-light.png';
import bluePulseCity from '../assets/themes/blue-pulse-city.png';
import bluePulseQingmiao from '../assets/themes/blue-pulse-qingmiao.png';
import snowGarden from '../assets/themes/snow-garden.png';
import moonlitSwordswoman from '../assets/themes/moonlit-swordswoman.png';
import './desktop-skin-settings.css';

const skins = [
  { id: 'default', name: '默认外观' },
  { id: 'peach-light', name: '蜜桃微光', image: peachLight },
  { id: 'blue-pulse', name: '蓝脉冲', image: bluePulseCity, portrait: bluePulseQingmiao },
  { id: 'snow-garden', name: '雪庭', image: snowGarden },
] as const;

const backgrounds = [
  { id: 'plain', name: '跟随皮肤' },
  { id: 'moonlit-swordswoman', name: '月下剑影', image: moonlitSwordswoman },
] as const;

function WorkspaceBackgroundSettings() {
  const [background, setBackground] = useState<WorkspaceBackground>(() =>
    document.documentElement.dataset.lightmaoWorkspaceBackground === 'moonlit-swordswoman'
      ? 'moonlit-swordswoman'
      : 'plain',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function selectBackground(value: WorkspaceBackground) {
    setBusy(true);
    setError('');
    try {
      setBackground(await setWorkspaceBackground(value));
    } catch {
      setError('工作台背景保存失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="workspace-background-settings"
      aria-labelledby="workspace-background-heading"
    >
      <h2 id="workspace-background-heading">工作台背景</h2>
      <p className="form-hint">只改变工作台的背景，保留当前皮肤和桌宠。</p>
      <div
        className="skin-options workspace-background-options"
        role="radiogroup"
        aria-labelledby="workspace-background-heading"
      >
        {backgrounds.map((option) => (
          <label className="skin-option" key={option.id}>
            {'image' in option ? (
              <img
                className="skin-thumbnail workspace-background-thumbnail"
                src={option.image}
                alt=""
              />
            ) : (
              <span className="skin-thumbnail skin-thumbnail-default" aria-hidden="true">
                <span />
                <span />
              </span>
            )}
            <span className="skin-option-name">
              <input
                type="radio"
                name="lightmao-workspace-background"
                value={option.id}
                checked={background === option.id}
                disabled={busy}
                onChange={() => void selectBackground(option.id)}
              />
              {option.name}
            </span>
          </label>
        ))}
      </div>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

export function DesktopSkinSettings() {
  const [skin, setSkin] = useState<DesktopSkin>(
    () =>
      skins.find(({ id }) => id === document.documentElement.dataset.lightmaoSkin)?.id ?? 'default',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function selectSkin(value: DesktopSkin) {
    const previousSkin = skin;
    setSkin(value);
    setBusy(true);
    setError('');
    try {
      setSkin(await setDesktopSkin(value));
    } catch {
      setSkin(previousSkin);
      setError('界面皮肤保存失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="skin-settings" aria-labelledby="desktop-skin-heading">
      <header className="page-heading">
        <div>
          <h1 id="desktop-skin-heading">界面皮肤</h1>
          <p>选择工作台的背景和配色。设置保存在此设备上。</p>
        </div>
      </header>
      <div className="skin-options" role="radiogroup" aria-labelledby="desktop-skin-heading">
        {skins.map((option) => (
          <label className="skin-option" key={option.id}>
            {'portrait' in option ? (
              <img
                className="skin-thumbnail skin-thumbnail-composite"
                src={option.portrait}
                style={{ backgroundImage: `url(${option.image})` }}
                alt=""
              />
            ) : 'image' in option ? (
              <img className="skin-thumbnail" src={option.image} alt="" />
            ) : (
              <span className="skin-thumbnail skin-thumbnail-default" aria-hidden="true">
                <span />
                <span />
              </span>
            )}
            <span className="skin-option-name">
              <input
                type="radio"
                name="lightmao-ui-skin"
                value={option.id}
                checked={skin === option.id}
                disabled={busy}
                onChange={() => void selectSkin(option.id)}
              />
              {option.name}
            </span>
          </label>
        ))}
      </div>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      {hasWorkspaceBackground() && <WorkspaceBackgroundSettings />}
    </section>
  );
}
