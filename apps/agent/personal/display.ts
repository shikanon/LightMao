import type { PersonalWorkView } from '../../../packages/shared/personal-agent.ts';
import { maskCredentials } from '../../../packages/shared/provider-error.ts';

// Mask the display copy only. Stored messages, references and plan receipts
// still need the original text. Apply before truncating search / reply previews.
const hidden = '••••••';
// Plans may restate a Chinese field without its colon. Keep ordinary prose
// such as “密码是什么” and “password reset” readable.
const field =
  /(?:密码|口令|验证码|密钥|\b(?:password|api[_ -]?key|(?:access|refresh)[_ -]?token|secret))["'\x60]?[ \t]*[:=：][ \t]*/;
const inline = /(?:密码|口令|验证码|密钥)(?:[ \t]+|[是为][ \t]*)(?=[\x21-\x7e])/;
const value = /(?:"[^"\r\n]*"|'[^'\r\n]*'|\x60[^\x60\r\n]*\x60|“[^”\r\n]*”|[^\s，。；、）】」]+)/;
const labeled = new RegExp('(' + field.source + '|' + inline.source + ')' + value.source, 'gi');

export function personalDisplayText(text: string) {
  return text
    .replace(labeled, '$1' + hidden)
    .replace(/(\bbearer[ \t]+)[a-z\d._~+/-]+=*/gi, '$1' + hidden)
    .replace(/\bsk-[a-z\d_-]{12,}/gi, hidden);
}

// Context is working material, not a provider diagnostic. Keep the exact
// spelling of public links, including escaped paths, query parameters and hashes.
const webLink = /https?:\/\/[^\s<>"'，。；！？、」』）】]+/gi;
const privateParameter =
  /(?:^|[-_])(?:token|key|password|secret|auth|authorization|signature|sig|credential|accesskeyid|apiKey|accessToken|refreshToken|sessionid)$/i;
export function personalContextText(text: string) {
  const body = text
    .replace(
      /\b(?:s3|oss|tos):\/\/[^\s"'<>]+|\b(?:https?|s3|oss|tos)%3a%2f%2f[^\s"'<>]+/gi,
      '<url removed>',
    )
    .replace(/\bdata(?::|%3a)[^\s"'<>]+/gi, '<data removed>')
    .replace(webLink, (raw) => {
      const url = URL.parse(raw);
      if (!url || url.username || url.password) return '<url removed>';
      const fragment = new URLSearchParams(url.hash.slice(1).split('?').at(-1));
      return [...url.searchParams.keys(), ...fragment.keys()].some((key) =>
        privateParameter.test(key),
      )
        ? '<url removed>'
        : raw;
    });
  return maskCredentials(personalDisplayText(body).replace(/\bark-[\w-]{12,}/gi, '<redacted>'));
}

export function referenceLinks(text: string) {
  return [...new Set(personalContextText(text).match(webLink) ?? [])];
}

export function personalDisplayWork(work: PersonalWorkView): PersonalWorkView {
  const { decision } = work;
  return {
    ...work,
    projectName: personalDisplayText(work.projectName),
    title: personalDisplayText(work.title),
    progress: work.progress && personalDisplayText(work.progress),
    detail: work.detail && personalDisplayText(work.detail),
    decision: decision && {
      ...decision,
      question: personalDisplayText(decision.question),
      options: decision.options.map(personalDisplayText),
    },
  };
}
