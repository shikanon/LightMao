import { useSyncExternalStore } from 'react';
import { logoInks } from '../../../desktop/skin-logo.mjs';
export * from '../../../../packages/ui/UI';
import {
  catLogoUrl, currentAppearance, selectedProfile, skinLogoUrl, subscribeLogo,
  type LogoColor, type SkinProfile,
} from '../appearance';

// The original 月弧 mark has near-white paper and black ink. Isolate its ink
// in sRGB, keeping antialiased strokes and the source's transparent corners.
export function LogoFilters() {
  return (
    <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true">
      <defs>
        {Object.entries(logoInks).map(([key, color]) => (
          <filter key={key} id={`cat-${key}`} colorInterpolationFilters="sRGB">
            <feColorMatrix type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  -1.2 0 0 0 1.17" />
            <feComposite in2="SourceAlpha" operator="in" result="ink" />
            <feGaussianBlur in="ink" stdDeviation="0.58" result="edge" />
            <feComposite in="ink" in2="edge" operator="arithmetic"
              k2="1.35" k3="1.8" k4="-0.12" result="stroke" />
            <feFlood floodColor={color} />
            <feComposite in2="stroke" operator="in" />
          </filter>
        ))}
      </defs>
    </svg>
  );
}

export function LogoMark({ size, profile, color }: {
  size: number;
  profile?: SkinProfile;
  color?: LogoColor;
}) {
  const appearance = useSyncExternalStore(subscribeLogo, currentAppearance, currentAppearance);
  const active = selectedProfile(appearance);
  const choice = color ?? appearance.logoColor ?? 'auto';
  const src = skinLogoUrl(profile ?? active, choice);
  const filter = choice === 'auto' ? 'var(--cat-filter, url(#cat-black))' : `url(#cat-${choice})`;
  return (
    <img
      className="logo-mark"
      src={src}
      style={src === catLogoUrl ? { filter } : undefined}
      alt=""
      width={size}
      height={size}
      draggable={false}
    />
  );
}

export function Logo({ small = false }: { small?: boolean }) {
  return (
    <span className={`logo ${small ? 'small' : ''}`}>
      <LogoMark size={small ? 26 : 34} />
      <span>LightMao</span>
    </span>
  );
}
