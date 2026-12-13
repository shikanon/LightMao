export const builtInLogos = ['lightmao-silhouette', 'lightmao', 'lightmao-coral'];

export function skinLogo({ artwork, palette, logo, logoImage }) {
  if (logo === 'personal' && logoImage?.startsWith('data:image/png;base64,')) return logoImage;
  if (builtInLogos.includes(logo)) return logo;
  const skin = artwork === 'none' || artwork === 'personal' ? palette : artwork;
  if (skin === 'default') return 'lightmao-silhouette';
  return skin === 'peach-light' || skin === 'blue-pulse' ? 'lightmao-coral' : 'lightmao';
}
