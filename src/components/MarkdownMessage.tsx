import React, { useState } from 'react';
import { Check, Copy, Eye, EyeOff, PanelRightOpen } from 'lucide-react';

interface MarkdownMessageProps {
  text: string;
  accentCss?: string;
  onOpenAsArtifact?: (lang: string, code: string) => void;
}

interface ParsedBlock {
  type: 'code' | 'table' | 'heading' | 'ul' | 'ol' | 'blockquote' | 'hr' | 'paragraph';
  lang?: string;
  level?: number;
  content?: string;
  items?: string[];
  headers?: string[];
  rows?: string[][];
}

function renderInlineMarkdown(line: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRegex =
    /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)]+\)|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong
          key={`b-${keyIdx++}`}
          className="font-semibold text-neutral-950 dark:text-white"
        >
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={`c-${keyIdx++}`}
          className="px-1.5 py-0.5 rounded-md bg-neutral-100 dark:bg-white/[0.08] border border-neutral-200/80 dark:border-white/[0.08] font-mono text-[13px] text-neutral-900 dark:text-neutral-100"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('[')) {
      const linkMatch = token.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
      if (linkMatch) {
        nodes.push(
          <a
            key={`a-${keyIdx++}`}
            href={linkMatch[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sky-700 dark:text-sky-300 underline decoration-sky-600/40 dark:decoration-sky-400/40 underline-offset-2 hover:text-sky-900 dark:hover:text-sky-200 transition-colors"
          >
            {linkMatch[1]}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(
        <em
          key={`i-${keyIdx++}`}
          className="italic text-neutral-800 dark:text-neutral-200"
        >
          {token.slice(1, -1)}
        </em>,
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes;
}

function parseMarkdownBlocks(raw: string): ParsedBlock[] {
  const blocks: ParsedBlock[] = [];
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim().toLowerCase() || '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({
        type: 'code',
        lang,
        content: codeLines.join('\n'),
      });
      continue;
    }

    // Markdown table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])
    ) {
      const splitRow = (row: string) =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const headers = splitRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'blockquote', content: quoteLines.join('\n') });
      continue;
    }

    // Heading (h1-h4)
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: headingMatch[1].length,
        content: headingMatch[2],
      });
      i++;
      continue;
    }

    // Unordered list
    if (/^[-*•]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*•]\s+/, '').trim());
        i++;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // Ordered list
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, '').trim());
        i++;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    // Paragraph (group consecutive plain lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trim().startsWith('```') &&
      !lines[i].trim().startsWith('>') &&
      !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim()) &&
      !/^#{1,4}\s+/.test(lines[i].trim()) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    blocks.push({ type: 'paragraph', content: paraLines.join('\n') });
  }

  return blocks;
}

const CodeBlockView: React.FC<{
  lang: string;
  code: string;
  onOpenAsArtifact?: (lang: string, code: string) => void;
}> = ({ lang, code, onOpenAsArtifact }) => {
  const [copied, setCopied] = useState(false);
  const [showPreview, setShowPreview] = useState(false);

  const normalizedLang = lang || 'text';
  const canPreview =
    normalizedLang === 'html' ||
    normalizedLang === 'svg' ||
    (code.trim().startsWith('<') &&
      (code.includes('<html') || code.includes('<div') || code.includes('<svg')));

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard errors
    }
  };

  return (
    <div className="my-3.5 rounded-xl overflow-hidden bg-[#161616] dark:bg-[#0f0f0f] border border-neutral-200 dark:border-white/[0.08]">
      <div className="px-3.5 py-2 bg-[#232323] dark:bg-[#1a1a1a] border-b border-white/[0.08] flex items-center justify-between gap-2">
        <span className="font-mono text-xs text-neutral-300 select-none">
          {lang || 'code'}
        </span>
        <div className="flex items-center gap-1">
          {onOpenAsArtifact && (
            <button
              type="button"
              onClick={() => onOpenAsArtifact(normalizedLang, code)}
              className="min-h-[28px] px-2 rounded-md text-xs font-medium text-neutral-300 hover:text-white hover:bg-white/10 flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
            >
              <PanelRightOpen className="w-3.5 h-3.5" />
              <span>Artifact</span>
            </button>
          )}
          {canPreview && (
            <button
              type="button"
              onClick={() => setShowPreview((p) => !p)}
              className="min-h-[28px] px-2 rounded-md text-xs font-medium text-neutral-300 hover:text-white hover:bg-white/10 flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
            >
              {showPreview ? (
                <EyeOff className="w-3.5 h-3.5" />
              ) : (
                <Eye className="w-3.5 h-3.5" />
              )}
              <span>{showPreview ? 'Code' : 'Preview'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="min-h-[28px] px-2 rounded-md text-xs font-medium text-neutral-300 hover:text-white hover:bg-white/10 flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
            aria-label="Copy code"
          >
            {copied ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
        </div>
      </div>

      {showPreview && canPreview ? (
        <div className="bg-white">
          <iframe
            title="Live Code Sandbox Preview"
            sandbox="allow-scripts"
            srcDoc={code}
            className="w-full h-64 border-0"
          />
        </div>
      ) : (
        <pre className="p-4 overflow-x-auto holo-scroll text-[13px] leading-relaxed font-mono text-neutral-100">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
};

export function stripMarkdownForSpeech(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' (Code block shown on screen.) ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^#{1,4}\s+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export const MarkdownMessage: React.FC<MarkdownMessageProps> = ({
  text,
  onOpenAsArtifact,
}) => {
  const blocks = parseMarkdownBlocks(text);

  return (
    <div className="space-y-3 text-[15px] leading-[1.7] text-neutral-800 dark:text-[#ececec] break-words min-w-0">
      {blocks.map((block, idx) => {
        if (block.type === 'code') {
          return (
            <CodeBlockView
              key={`code-${idx}`}
              lang={block.lang || ''}
              code={block.content || ''}
              onOpenAsArtifact={onOpenAsArtifact}
            />
          );
        }
        if (block.type === 'hr') {
          return (
            <hr
              key={`hr-${idx}`}
              className="my-4 border-neutral-200 dark:border-white/10"
            />
          );
        }
        if (block.type === 'blockquote') {
          return (
            <blockquote
              key={`bq-${idx}`}
              className="my-2 px-4 py-2.5 rounded-xl bg-neutral-100/80 dark:bg-white/[0.04] border border-neutral-200/80 dark:border-white/[0.08] text-neutral-700 dark:text-neutral-300 text-sm leading-relaxed whitespace-pre-wrap"
            >
              {renderInlineMarkdown(block.content || '')}
            </blockquote>
          );
        }
        if (block.type === 'heading') {
          const size =
            block.level === 1
              ? 'text-lg font-semibold text-neutral-950 dark:text-white mt-4 first:mt-0'
              : block.level === 2
                ? 'text-base font-semibold text-neutral-950 dark:text-white mt-3.5 first:mt-0'
                : 'text-[15px] font-semibold text-neutral-900 dark:text-neutral-100 mt-3 first:mt-0';
          return (
            <h4 key={`h-${idx}`} className={size}>
              {renderInlineMarkdown(block.content || '')}
            </h4>
          );
        }
        if (block.type === 'ul') {
          return (
            <ul
              key={`ul-${idx}`}
              className="space-y-1.5 pl-5 list-disc marker:text-neutral-400 dark:marker:text-neutral-500"
            >
              {(block.items ?? []).map((item, i) => (
                <li key={i} className="leading-[1.68]">
                  {renderInlineMarkdown(item)}
                </li>
              ))}
            </ul>
          );
        }
        if (block.type === 'ol') {
          return (
            <ol
              key={`ol-${idx}`}
              className="space-y-1.5 pl-5 list-decimal marker:text-neutral-500 dark:marker:text-neutral-400"
            >
              {(block.items ?? []).map((item, i) => (
                <li key={i} className="leading-[1.68]">
                  {renderInlineMarkdown(item)}
                </li>
              ))}
            </ol>
          );
        }
        if (block.type === 'table' && block.headers) {
          return (
            <div
              key={`tbl-${idx}`}
              className="my-3 overflow-x-auto holo-scroll rounded-xl border border-neutral-200 dark:border-white/10 bg-white dark:bg-[#171717]"
            >
              <table className="w-full text-left border-collapse text-[13px] tabular-nums">
                <thead>
                  <tr className="border-b border-neutral-200 dark:border-white/10 bg-neutral-50 dark:bg-white/[0.04]">
                    {block.headers.map((h, hi) => (
                      <th
                        key={hi}
                        className="px-3.5 py-2.5 font-semibold text-neutral-900 dark:text-white whitespace-nowrap"
                      >
                        {renderInlineMarkdown(h)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200/70 dark:divide-white/[0.06]">
                  {(block.rows ?? []).map((row, ri) => (
                    <tr
                      key={ri}
                      className="hover:bg-neutral-50/70 dark:hover:bg-white/[0.02] transition-colors"
                    >
                      {row.map((cell, ci) => (
                        <td
                          key={ci}
                          className="px-3.5 py-2.5 text-neutral-700 dark:text-neutral-200 align-top"
                        >
                          {renderInlineMarkdown(cell)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return (
          <p key={`p-${idx}`} className="whitespace-pre-wrap">
            {renderInlineMarkdown(block.content || '')}
          </p>
        );
      })}
    </div>
  );
};
