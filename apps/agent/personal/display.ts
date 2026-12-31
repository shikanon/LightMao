import type { PersonalWorkView } from '../../../packages/shared/personal-agent.ts';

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

export function personalDisplayWork(work: PersonalWorkView): PersonalWorkView {
  const { decision } = work;
  return {
    ...work,
    projectName: personalDisplayText(work.projectName),
    title: personalDisplayText(work.title),
    detail: work.detail && personalDisplayText(work.detail),
    decision: decision && {
      ...decision,
      question: personalDisplayText(decision.question),
      options: decision.options.map(personalDisplayText),
    },
  };
}
