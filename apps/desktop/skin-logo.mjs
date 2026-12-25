export const builtInLogos = ['lightmao-silhouette', 'lightmao-orange', 'lightmao', 'lightmao-coral'];

export const logoInks = { black: '#000000', white: '#ffffff', orange: '#fb6e01', blue: '#3484f6' };

export function logoInk(palette, color = 'auto') {
  if (color === 'blue' || color === 'orange') return color;
  return palette === 'monochrome-dark' || palette === 'blue-pulse' ? 'white' : 'black';
}

export function skinLogo({ artwork, palette, logo, logoImage }, color = 'auto') {
  if (color !== 'auto' && !logo) return 'lightmao-silhouette';
  if (logo === 'personal' && logoImage?.startsWith('data:image/png;base64,')) return logoImage;
  if (builtInLogos.includes(logo)) return logo;
  const skin = artwork === 'none' || artwork === 'personal' ? palette : artwork;
  if (skin === 'default' || skin === 'monochrome-dark') return 'lightmao-silhouette';
  return skin === 'peach-light' || skin === 'blue-pulse' ? 'lightmao-coral' : 'lightmao';
}
