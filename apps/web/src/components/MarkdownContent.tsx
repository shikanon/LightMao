import { memo, useState, isValidElement, type ReactNode } from 'react';
import ReactMarkdown, { type Options } from 'react-markdown';
import { gfmTable } from 'micromark-extension-gfm-table';
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import type {} from 'remark-parse';
import type { Plugin } from 'unified';
import { Check, Copy } from 'lucide-react';
import { copyText } from '../clipboard';

// Enable just tables so ordinary text and project links keep their existing semantics.
const remarkTables: Plugin = function () {
  const data = this.data();
  (data.micromarkExtensions ??= []).push(gfmTable());
  (data.fromMarkdownExtensions ??= []).push(gfmTableFromMarkdown());
};

function MarkdownTable({ children }: { children?: ReactNode }) {
  return (
    <div className="md-table-scroll" tabIndex={0} role="region" aria-label="表格">
      <table>{children}</table>
    </div>
  );
}

type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownNode[];
};

// Work on the parsed tree so fenced examples and existing link labels stay literal.
const remarkFileLinks: Plugin<[(value: string) => boolean]> = (isFile) => {
  function visit(node: MarkdownNode) {
    if (!node.children || node.type === 'link' || node.type === 'linkReference') return;
    node.children.forEach((child, index, siblings) => {
      if (child.type === 'inlineCode' && child.value && isFile(child.value)) {
        siblings[index] = { type: 'link', url: child.value, children: [child] };
      } else {
        visit(child);
      }
    });
  }
  return visit;
};

type MarkdownProps = Omit<Options, 'remarkPlugins'> & {
  isInlineFile?: (value: string) => boolean;
};

export const Markdown = memo(function Markdown({ components, isInlineFile, ...props }: MarkdownProps) {
  return (
    <ReactMarkdown
      {...props}
      remarkPlugins={isInlineFile ? [remarkTables, [remarkFileLinks, isInlineFile]] : [remarkTables]}
      components={{ table: MarkdownTable, ...components }}
    />
  );
});

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const codeChild = isValidElement<{ className?: string; children?: ReactNode }>(children)
    ? children
    : undefined;
  const className = codeChild?.props.className || '';
  const langMatch = /language-([^\s]+)/.exec(className);
  const language = langMatch?.[1] || 'text';
  const raw = extractText(codeChild ? codeChild.props.children : children).replace(/\n$/, '');

  const handleCopy = () => {
    void copyText(raw)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => {});
  };

  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span>{language}</span>
        <button
          type="button"
          className="md-code-copy"
          aria-label="复制代码"
          onClick={handleCopy}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

export const MarkdownContent = memo(function MarkdownContent({ children }: { children: string }) {
  return (
    <div className="md-content">
      <Markdown
        components={{
          pre: ({ children: node }) => <CodeBlock>{node}</CodeBlock>,
        }}
      >
        {children}
      </Markdown>
    </div>
  );
});
