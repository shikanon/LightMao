const presets = require('./skin-presets.json');
const { builtInLogos } = require('./skin-logo.mjs');

const palettes = new Set(Object.values(presets).map(({ palette }) => palette));
const artworks = new Set([...Object.values(presets).map(({ artwork }) => artwork), 'personal']);
const imageLimit = 3 * 1024 * 1024;
const moonlit = 'moonlit-swordswoman';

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

// Uploaded logos arrive as a square PNG from the editor, independent of the wallpaper.
function validLogoImage(value) {
  if (
    typeof value !== 'string' ||
    value.length > 400000 ||
    !value.startsWith('data:image/png;base64,') ||
    !personalImage(value)
  )
    return false;
  const png = Buffer.from(value.slice(value.indexOf(',') + 1), 'base64');
  return (
    png.length >= 45 &&
    png.toString('ascii', 12, 16) === 'IHDR' &&
    png.readUInt32BE(16) === 256 &&
    png.readUInt32BE(20) === 256
  );
}

function validateAppearance(value) {
  if (
    !value ||
    typeof value.selected !== 'string' ||
    (!Object.hasOwn(presets, value.selected) && value.selected !== 'custom')
  )
    throw new Error('界面皮肤无效');
  const { selected, custom } = value;
  const result = { selected };
  if (value.logoColor !== undefined) {
    if (!['auto', 'orange', 'blue'].includes(value.logoColor)) throw new Error('Logo 颜色无效');
    if (value.logoColor !== 'auto') result.logoColor = value.logoColor;
  }
  if (value.fontColors !== undefined) {
    const colors = value.fontColors;
    if (!colors || typeof colors !== 'object' || Array.isArray(colors))
      throw new Error('字体颜色配置无效');
    const fonts = {};
    for (const [id, group] of Object.entries(colors)) {
      if (
        (!Object.hasOwn(presets, id) && id !== 'custom') ||
        !group ||
        ['heading', 'text', 'muted'].some(
          (key) => typeof group[key] !== 'string' || !/^#[a-f0-9]{6}$/i.test(group[key]),
        )
      )
        throw new Error('字体颜色无效');
      fonts[id] = { heading: group.heading, text: group.text, muted: group.muted };
    }
    if (Object.keys(fonts).length) result.fontColors = fonts;
  }
  if (custom === undefined && selected !== 'custom') return result;
  if (
    !custom ||
    typeof custom.name !== 'string' ||
    !custom.name.trim() ||
    custom.name.length > 30 ||
    !palettes.has(custom.palette) ||
    !artworks.has(custom.artwork) ||
    !Number.isInteger(custom.opacity) ||
    custom.opacity < 0 ||
    custom.opacity > 100 ||
    (custom.logo !== undefined &&
      (custom.logo === 'personal'
        ? !validLogoImage(custom.logoImage)
        : !builtInLogos.includes(custom.logo))) ||
    (custom.artwork === 'personal' && !personalImage(custom.image))
  )
    throw new Error('专属皮肤配置无效');
  return {
    ...result,
    custom: {
      name: custom.name.trim(),
      palette: custom.palette,
      artwork: custom.artwork,
      opacity: custom.opacity,
      ...(custom.logo ? { logo: custom.logo } : {}),
      ...(custom.logo === 'personal' ? { logoImage: custom.logoImage } : {}),
      ...(custom.artwork === 'personal' ? { image: custom.image } : {}),
    },
  };
}

function readAppearance({ appearance, skin, workspaceBackground }) {
  if (appearance) {
    try {
      const validated = validateAppearance(appearance);
      const { selected, custom } = validated;
      // Earlier builds generated this profile when migrating a standalone wallpaper.
      if (
        custom?.name === '月下剑影 · 原有配色' &&
        !custom.logo &&
        custom.artwork === moonlit &&
        custom.palette !== moonlit &&
        custom.opacity === 24
      ) {
        delete validated.custom;
        return { ...validated, selected: selected === 'custom' ? moonlit : selected };
      }
      return validated;
    } catch {}
  }
  if (workspaceBackground === moonlit) return { selected: moonlit };
  return { selected: palettes.has(skin) ? skin : 'default' };
}

function activeProfile({ selected, custom }) {
  return selected === 'custom' ? custom : presets[selected];
}

module.exports = { activeProfile, readAppearance, validateAppearance };
