// Built-in artwork determines the mascot even when a custom skin mixes palettes.
export function skinLogo({ artwork, palette }) {
  const skin = artwork === 'none' || artwork === 'personal' ? palette : artwork;
  return skin === 'peach-light' || skin === 'blue-pulse' ? 'lightmao-coral' : 'lightmao';
}
