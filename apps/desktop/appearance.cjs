const presets = require('./skin-presets.json');

const palettes = new Set(Object.values(presets).map(({ palette }) => palette));
const artworks = new Set([...Object.values(presets).map(({ artwork }) => artwork), 'personal']);
const imageLimit = 3 * 1024 * 1024;

function personalImage(value) {
  if (typeof value !== 'string' || value.length > (imageLimit / 3) * 4 + 24) return false;
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match || match[2].length % 4) return false;
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length > imageLimit || bytes.toString('base64') !== match[2]) return false;
  if (match[1] === 'png')
    return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (match[1] === 'jpeg') return bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
  return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
}

function validateAppearance(value) {
  if (
    !value ||
    typeof value.selected !== 'string' ||
    (!Object.hasOwn(presets, value.selected) && value.selected !== 'custom')
  )
    throw new Error('界面皮肤无效');
  const { selected, custom } = value;
  if (custom === undefined && selected !== 'custom') return { selected };
  if (
    !custom ||
    typeof custom.name !== 'string' ||
    !custom.name.trim() ||
    custom.name.length > 30 ||
    !palettes.has(custom.palette) ||
    !artworks.has(custom.artwork) ||
    !Number.isInteger(custom.opacity) ||
    custom.opacity < 0 ||
    custom.opacity > 30 ||
    (custom.artwork === 'personal' && !personalImage(custom.image))
  )
    throw new Error('专属皮肤配置无效');
  return {
    selected,
    custom: {
      name: custom.name.trim(),
      palette: custom.palette,
      artwork: custom.artwork,
      opacity: custom.opacity,
      ...(custom.artwork === 'personal' ? { image: custom.image } : {}),
    },
  };
}

function readAppearance({ appearance, skin, workspaceBackground }) {
  if (appearance) {
    try {
      return validateAppearance(appearance);
    } catch {}
  }
  const palette = palettes.has(skin) ? skin : 'default';
  if (workspaceBackground !== 'moonlit-swordswoman') return { selected: palette };
  const moonlit = presets['moonlit-swordswoman'];
  if (palette === moonlit.palette) return { selected: 'moonlit-swordswoman' };
  return {
    selected: 'custom',
    custom: { ...moonlit, name: '月下剑影 · 原有配色', palette },
  };
}

function activePalette(appearance) {
  return appearance.selected === 'custom'
    ? appearance.custom.palette
    : presets[appearance.selected].palette;
}

module.exports = { activePalette, readAppearance, validateAppearance };
