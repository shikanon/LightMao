import type { Receipt } from './memory-directive.ts';
export type ProjectMemoryCorrection = {
  subject: string;
  previous?: string;
  current: string;
  start: number;
  end: number;
  declaration: boolean;
  temporary?: boolean;
};

export function projectCorrection(
  text: string,
  directive?: Receipt,
): ProjectMemoryCorrection | undefined {
  if (!directive || (directive.action !== 'remember' && directive.action !== 'correct')) return;
  const { title, value, previous, quote, temporary } = directive;
  const start = text.indexOf(quote);
  if (!title || !value || start < 0) return;
  return {
    subject: title,
    current: value,
    previous,
    start,
    end: start + quote.length,
    declaration: directive.action === 'remember',
    temporary,
  };
}

export function projectObservation(text: string, directive?: Receipt) {
  if (directive?.action !== 'observe' || !directive.title) return;
  const start = text.indexOf(directive.quote);
  if (start < 0) return;
  return {
    title: directive.title,
    claim: directive.quote,
    start,
    end: start + directive.quote.length,
  };
}
