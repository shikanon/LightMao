import { logoInk, skinLogo, type BuiltInLogo, type LogoColor } from '../../desktop/skin-logo.mjs';
import presets from '../../desktop/skin-presets.json';
import windowColors from '../../desktop/window-colors.json';
import peachLight from './assets/themes/peach-light.png';
import bluePulseCity from './assets/themes/blue-pulse-city.png';
import bluePulsePortrait from './assets/themes/blue-pulse-qingmiao.png';
import snowGarden from './assets/themes/snow-garden.png';
import moonlitSwordswoman from './assets/themes/moonlit-swordswoman.png';

type Preset = keyof typeof presets;
export type SkinPalette = Preset;
export type SkinArtwork = keyof typeof skinArtwork | 'none' | 'personal';
export interface SkinProfile {
  name: string;
  palette: SkinPalette;
  artwork: SkinArtwork;
  opacity: number;
  image?: string;
  logo?: BuiltInLogo | 'personal';
  logoImage?: string;
}
export type FontColors = { heading: string; text: string; muted: string };
export type { LogoColor };
export interface DesktopAppearance {
  logoColor?: LogoColor;
  fontColors?: Partial<Record<Preset | 'custom', FontColors>>;
  selected: Preset | 'custom';
  custom?: SkinProfile;
}

export const skinPresets = presets as Record<Preset, SkinProfile>;
export const skinArtwork = {
  'peach-light': peachLight,
  'blue-pulse': bluePulseCity,
  'snow-garden': snowGarden,
  'moonlit-swordswoman': moonlitSwordswoman,
};
export { bluePulsePortrait };

export const selectedProfile = ({ selected, custom }: DesktopAppearance) =>
  selected === 'custom' ? (custom ?? skinPresets.default) : skinPresets[selected];

const artworkUrl = (profile: SkinProfile) =>
  profile.artwork === 'none'
    ? undefined
    : profile.artwork === 'personal'
      ? profile.image
      : skinArtwork[profile.artwork];

const cssUrl = (url: string | undefined) => (url ? `url(${JSON.stringify(url)})` : 'none');

export function skinArtStyles(profile: SkinProfile) {
  const { color, symbolColor } = windowColors[profile.palette];
  return {
    '--window-frame': color,
    '--window-ink': symbolColor,
    '--cat-filter': `url(#cat-${logoInk(profile.palette)})`,
    '--skin-art-image': cssUrl(artworkUrl(profile)),
    '--skin-art-portrait': cssUrl(profile.artwork === 'blue-pulse' ? bluePulsePortrait : undefined),
    '--skin-art-opacity': `${profile.opacity}%`,
  };
}

let appearance: DesktopAppearance = { selected: 'default' };
let activeImageUrl: string | undefined;
export const currentAppearance = () => appearance;
export const catLogoUrl = '/assets/lightmao-silhouette.png';
export function skinLogoUrl(profile: SkinProfile, color: LogoColor = 'auto') {
  const logo = skinLogo(profile, color);
  return logo.startsWith('data:') ? logo : `/assets/${logo}.png`;
}
const logoListeners = new Set<() => void>();

export function subscribeLogo(listener: () => void) {
  logoListeners.add(listener);
  return () => {
    logoListeners.delete(listener);
  };
}

function imageObjectUrl(dataUrl: string) {
  const comma = dataUrl.indexOf(',');
  const mime = dataUrl.slice(5, dataUrl.indexOf(';'));
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

let defaults: FontColors;
let surface: string;
export const defaultFontSurface = () => surface;
export const defaultFontColors = () => defaults;

function applyFontColors(root: HTMLElement, colors?: FontColors) {
  const keys = ['heading', 'text', 'muted'] as const;
  for (const key of keys) root.style.removeProperty('--' + key);
  const style = getComputedStyle(root);
  const token = (key: string) =>
    style
      .getPropertyValue('--' + key)
      .trim()
      .replace(/^#([a-f0-9])([a-f0-9])([a-f0-9])$/i, '#$1$1$2$2$3$3');
  surface = token('page-surface');
  defaults = {
    heading: token('heading') || token('text'),
    text: token('text'),
    muted: token('muted'),
  };
  if (colors) for (const key of keys) root.style.setProperty('--' + key, colors[key]);
}

export function applyAppearance(value: DesktopAppearance) {
  appearance = value;
  const profile = selectedProfile(value);
  const root = document.documentElement;
  if (value.selected === 'default' || value.selected === 'custom')
    delete root.dataset.lightmaoPreset;
  else root.dataset.lightmaoPreset = value.selected;
  if (profile.palette === 'default') delete root.dataset.lightmaoSkin;
  else root.dataset.lightmaoSkin = profile.palette;
  if (profile.artwork === 'none' || !profile.opacity) delete root.dataset.lightmaoArtwork;
  else root.dataset.lightmaoArtwork = profile.artwork;
  const previousUrl = activeImageUrl;
  activeImageUrl =
    profile.artwork === 'personal' && profile.image && profile.opacity
      ? imageObjectUrl(profile.image)
      : undefined;
  for (const [key, style] of Object.entries(skinArtStyles({ ...profile, image: activeImageUrl }))) {
    root.style.setProperty(key, style);
  }
  applyFontColors(root, value.fontColors?.[value.selected]);
  if (previousUrl) URL.revokeObjectURL(previousUrl);

  const logoUrl = skinLogoUrl(profile, value.logoColor);
  const favicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (favicon && favicon.getAttribute('href') !== logoUrl) favicon.href = logoUrl;
  for (const listener of logoListeners) listener();
}
