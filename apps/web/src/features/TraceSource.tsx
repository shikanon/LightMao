import { memo, useState, type ReactNode } from 'react';
import { Check, Copy, FileCode2, WrapText } from 'lucide-react';
import { common, createLowlight } from 'lowlight';
import { copyText } from '../clipboard';
import type { TraceFile } from './trace-file';

const syntax = createLowlight(common);
type Token = ReturnType<typeof syntax.highlight>['children'][number];

function spans(nodes: readonly Token[]): ReactNode {
  return nodes.map((node, i) => {
    if (node.type === 'text') return node.value;
    if (node.type !== 'element') return null;
    const classes = node.properties.className;
    return <span key={i} className={Array.isArray(classes) ? classes.join(' ') : undefined}>
      {spans(node.children)}
    </span>;
  });
}

// Source text is untrusted. Render only tokens as text and spans, never as HTML.
const Highlight = memo(function Highlight({ path, text }: { path: string; text: string }) {
  const ext = path.split('.').pop()?.toLowerCase() || '';
  const lang = /^(?:mjs|cjs|jsx)$/.test(ext) ? 'js' : ext === 'tsx' ? 'ts' : ext;
  if (text.length <= 65536 && syntax.registered(lang)) {
    try {
      return <>{spans(syntax.highlight(lang, text).children)}</>;
    } catch { /* Unsupported syntax still has a plain text preview. */ }
  }
  return <>{text}</>;
});

function SourceBlock({ path, label, text }: { path: string; label: string; text: string }) {
  const [wrapped, setWrapped] = useState(false);
  const [copy, setCopy] = useState('复制');
  const lines = text.split(/\r\n?|\n/).length;
  return (
    <section className="trace-source">
      <header>
        <FileCode2 size={15} />
        <strong data-tooltip={path}>{path}</strong>
        <span>{label} · {lines} 行</span>
        <button type="button" aria-pressed={wrapped} onClick={() => setWrapped(!wrapped)}>
          <WrapText size={14} />换行
        </button>
        <button type="button" onClick={async () => {
          try { await copyText(text); setCopy('已复制'); }
          catch { setCopy('复制失败'); }
          setTimeout(() => setCopy('复制'), 1600);
        }}>
          {copy === '已复制' ? <Check size={14} /> : <Copy size={14} />}{copy}
        </button>
      </header>
      <pre className={wrapped ? 'is-wrapped' : undefined} tabIndex={0} aria-label={path + ' ' + label}>
        {!wrapped && lines <= 4000 && (
          <span className="trace-line-numbers" aria-hidden="true">
            {Array.from({ length: lines }, (_, n) => n + 1).join('\n')}
          </span>
        )}
        <code><Highlight path={path} text={text} /></code>
      </pre>
    </section>
  );
}

export default function TraceSource({ file }: { file: TraceFile }) {
  return <>{file.blocks.map((block, i) => <SourceBlock key={i} path={file.path} {...block} />)}</>;
}
