export const builtInLogos: readonly ['lightmao-silhouette', 'lightmao-orange', 'lightmao', 'lightmao-coral'];
export type BuiltInLogo = (typeof builtInLogos)[number];
export type LogoColor = 'auto' | 'orange' | 'blue';
export const logoInks: Readonly<Record<'black' | 'white' | 'orange' | 'blue', string>>;
export function logoInk(palette: string, color?: LogoColor): keyof typeof logoInks;
export function skinLogo(profile: {
  artwork: string;
  palette: string;
  logo?: BuiltInLogo | 'personal';
  logoImage?: string;
}, color?: LogoColor): string;
