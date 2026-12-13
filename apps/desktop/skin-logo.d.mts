export const builtInLogos: readonly ['lightmao-silhouette', 'lightmao', 'lightmao-coral'];
export type BuiltInLogo = (typeof builtInLogos)[number];
export function skinLogo(profile: {
  artwork: string;
  palette: string;
  logo?: BuiltInLogo | 'personal';
  logoImage?: string;
}): string;
