import { useSyncExternalStore } from 'react';
export * from '../../../../packages/ui/UI';
import { currentLogoUrl, skinLogoUrl, subscribeLogo, type SkinProfile } from '../appearance';

export function LogoMark({ size, profile }: { size: number; profile?: SkinProfile }) {
  const activeLogo = useSyncExternalStore(subscribeLogo, currentLogoUrl, currentLogoUrl);
  return (
    <img
      className="logo-mark"
      src={profile ? skinLogoUrl(profile) : activeLogo}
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
