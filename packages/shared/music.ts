export const soundKinds = ['bgm', 'music', 'sfx'] as const;
export type SoundKind = (typeof soundKinds)[number];
export const soundLabels: Record<SoundKind, string> = { bgm: 'BGM', music: '音乐', sfx: '音效' };
export const isSoundFile = (name: string) => /\.(mp3|m4a|wav|ogg|flac|aac|opus)$/i.test(name);
// Older catalogs had no category. Only the three original underscore tracks
// were published as BGM. Instrumental performances can still be music.
export const trackKind = (t: MusicTrack): SoundKind =>
  t.soundKind ?? (['morning', 'neon', 'mist'].includes(t.id) ? 'bgm' : 'music');

export const musicFormats = { mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav' } as const;
export type MusicFormat = keyof typeof musicFormats;
export interface MusicTrack {
  soundKind?: SoundKind;
  id: string;
  title: string;
  artist: string;
  version: string;
  vocal: '器乐' | '人声' | '非音乐';
  seconds: number;
  tags: string[];
  description: string;
  sha256: string;
  size: number;
  format: MusicFormat;
  usage: string;
  available: boolean;
}
export interface MusicCatalog<T extends MusicTrack = MusicTrack> {
  revision: number;
  items: T[];
}
export type PublishedMusic = MusicTrack & {
  published: boolean;
  evidence: string;
  preset?: boolean;
};
export const musicPath = '/api/official-music';
export const musicFileName = (t: MusicTrack) =>
  [t.title, t.artist, t.version]
    .join(' - ')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .slice(0, 78) +
  '.' +
  t.format;

const normalize = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
const aliases = [
  ['做饭', '烹饪', '做菜', '菜谱', '厨艺', '美食'],
  ['故里', '家乡', '思乡', '回家', '返乡', '故乡'],
  ['古风', '国风', '古典中国', '中国风'],
  ['温馨', '暖心', '温暖'],
  ['悲伤', '难过', '伤感', '忧伤', '催泪'],
  ['别离', '道别', '分别', '离别', '送别', '告别'],
  ['怀念', '怀旧', '回忆'],
  ['舒缓', '静谧', '安静', '平静', '宁静'],
  ['激昂', '燃向', '热血', '燃情', '燃爆', '高燃'],
  ['学生', '校园', '校庆'],
  ['婚庆', '婚礼', '结婚'],
  ['紧张', '紧迫', '压迫感'],
  ['疗愈', '治愈'],
  ['赛博', '霓虹', '夜景', '夜色'],
  ['战斗', '打斗', '打戏', '对战'],
  ['旅游', '旅拍', '旅行'],
  ['科技', '数码', '产品展示'],
  ['快节奏', '快剪', '卡点'],
  ['爱情', '恋爱', '情侣'],
  ['解说', '旁白', '口播'],
  ['乡下', '乡村', '田园'],
  ['夜晚', '深夜', '夜里'],
];
const instrumental =
  /无人声|无唱词|纯音乐|器乐|不要人声|没有人声|不要歌词|无歌词|纯伴奏|instrumental/gi;
const sung = /人声|演唱|歌唱|vocal/gi;
const intent =
  /(?:声音音效|音效|sfx|纯音乐|器乐|人声|配乐|歌曲|音乐|背景乐|伴奏|视频|推荐|适合|一首|帮我|制作|想要|用作|剪辑|bgm|mv|版)/gi;
export function searchMusic(items: MusicTrack[], raw: string) {
  const query = raw.trim().toLowerCase();
  if (!query) return items;
  const specific = /音效|\bsfx\b/i.test(query)
    ? 'sfx'
    : /^(bgm|背景音乐|背景乐|配乐)$/i.test(query)
      ? 'bgm'
      : query === '音乐'
        ? 'music'
        : undefined;
  if (specific) {
    items = items.filter((t) => trackKind(t) === specific);
    if (/^(音效|声音音效|sfx|bgm|背景音乐|背景乐|配乐|音乐)$/i.test(query)) return items;
  }
  const voice = query.match(instrumental) ? '器乐' : query.match(sung) ? '人声' : undefined;
  const phrase = normalize(query.replace(instrumental, '').replace(sung, '').replace(intent, ''));
  const exact = normalize(query);
  const title = query.match(/《([^》]+)》/)?.[1];
  const terms = query
    .split(/[\s,，、]+/)
    .map(normalize)
    .filter(Boolean);
  const titled = items.filter(
    (t) => normalize(t.title).length >= 2 && exact.includes(normalize(t.title)),
  );
  const names = (artist: string) =>
    artist
      .split(/[、，,]/)
      .map(normalize)
      .filter((a) => a.length >= 2);
  const named = titled.some((t) => names(t.artist).some((a) => exact.includes(a)));
  const scores = items.map((track) => {
    const name = normalize(track.title),
      artist = normalize(track.artist),
      version = normalize(track.version);
    const identity = name + artist + version;
    if ((voice && voice !== track.vocal) || (title && !name.includes(normalize(title)))) return 0;
    if (
      titled.length &&
      (!titled.includes(track) || (named && !names(track.artist).some((a) => exact.includes(a))))
    )
      return 0;
    if (exact === name || exact === artist) return 1000;
    if (!phrase) return voice ? 1 : 0;
    if (titled.length)
      return (
        950 +
        (names(track.artist).some((a) => exact.includes(a)) ? 20 : 0) +
        (exact.includes(version) ? 10 : 0) +
        track.tags.filter((tag) => exact.includes(normalize(tag))).length
      );
    if (terms.every((s) => identity.includes(s))) return 880;
    if (
      phrase.length >= 2 &&
      (identity.includes(phrase) ||
        (name.length > 1 && phrase.includes(name)) ||
        (artist.length > 1 && phrase.includes(artist)))
    ) {
      return 500 + (phrase.includes(artist) ? 100 : 0) + (phrase.includes(version) ? 80 : 0);
    }
    const tags = track.tags.map(normalize),
      body = normalize(track.description);
    const direct = tags.filter((tag) => phrase.includes(tag)).length;
    const similar = aliases.filter(
      (set) => set.some((w) => phrase.includes(w)) && set.some((w) => tags.includes(w)),
    ).length;
    const pairs = new Set<string>();
    for (let i = 0; i + 1 < phrase.length; i++) pairs.add(phrase.slice(i, i + 2));
    const hits = [...pairs].filter(
      (pair) => body.includes(pair) || version.includes(pair) || tags.some((t) => t.includes(pair)),
    ).length;
    if (!direct && !similar && hits < (phrase.length > 4 ? 2 : 1)) return 0;
    return direct * 9 + similar * 5 + hits;
  });
  return items
    .map((t, i) => ({ t, score: scores[i] }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || Number(b.t.available) - Number(a.t.available))
    .map((x) => x.t);
}

export async function verifiedMusicFile(file: Blob, track: MusicTrack) {
  if (file.size !== track.size) return false;
  const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return (
    Array.from(new Uint8Array(hash), (x) => x.toString(16).padStart(2, '0')).join('') ===
    track.sha256
  );
}
