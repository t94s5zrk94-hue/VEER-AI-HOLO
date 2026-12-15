import React, { useState } from 'react';
import { Check, Copy, Eye, EyeOff, PanelRightOpen } from 'lucide-react';

interface MarkdownMessageProps {
  text: string;
  accentCss?: string;
  onOpenAsArtifact?: (lang: string, code: string) => void;
}

interface ParsedBlock {
  type: 'code' | 'table' | 'heading' | 'ul' | 'ol' | 'paragraph';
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
        <strong key={`b-${keyIdx++}`} className="font-semibold text-white">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={`c-${keyIdx++}`}
          className="px-1.5 py-0.5 rounded bg-[#070b13] border border-white/10 font-mono text-[12px] text-sky-200"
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
            className="text-sky-300 underline decoration-sky-400/50 hover:text-sky-200"
          >
            {linkMatch[1]}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(
        <em key={`i-${keyIdx++}`} className="italic text-slate-200">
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

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim().toLowerCase() || 'code';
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

    // Heading
    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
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
      !/^#{1,3}\s+/.test(lines[i].trim()) &&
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

  const canPreview =
    lang === 'html' ||
    lang === 'svg' ||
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
    <div className="my-2.5 rounded-xl overflow-hidden bg-[#060a12] border border-white/10">
      <div className="px-3 py-1.5 bg-[#0d1424] border-b border-white/8 flex items-center justify-between gap-2">
        <span className="font-mono text-[11px] uppercase tracking-wider text-slate-400">
          {lang}
        </span>
        <div className="flex items-center gap-1.5">
          {onOpenAsArtifact && (
            <button
              type="button"
              onClick={() => onOpenAsArtifact(lang, code)}
              className="min-h-[28px] px-2 rounded-md text-[11px] font-medium text-amber-300 hover:text-white hover:bg-white/8 flex items-center gap-1 cursor-pointer"
            >
              <PanelRightOpen className="w-3 h-3" />
              <span>Artifact</span>
            </button>
          )}
          {canPreview && (
            <button
              type="button"
              onClick={() => setShowPreview((p) => !p)}
              className="min-h-[28px] px-2 rounded-md text-[11px] font-medium text-sky-300 hover:text-white hover:bg-white/8 flex items-center gap-1 cursor-pointer"
            >
              {showPreview ? (
                <EyeOff className="w-3 h-3" />
              ) : (
                <Eye className="w-3 h-3" />
              )}
              <span>{showPreview ? 'Code' : 'Preview'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="min-h-[28px] px-2 rounded-md text-[11px] font-medium text-slate-300 hover:text-white hover:bg-white/8 flex items-center gap-1 cursor-pointer"
          >
            {copied ? (
              <Check className="w-3 h-3 text-emerald-400" />
            ) : (
              <Copy className="w-3 h-3" />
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
        <pre className="p-3.5 overflow-x-auto text-xs leading-relaxed font-mono text-slate-100">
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
  accentCss = '#38bdf8',
  onOpenAsArtifact,
}) => {
  const blocks = parseMarkdownBlocks(text);

  return (
    <div className="space-y-2.5 text-sm leading-relaxed text-slate-100 break-words">
      {blocks.map((block, idx) => {
        if (block.type === 'code') {
          return (
            <CodeBlockView
              key={`code-${idx}`}
              lang={block.lang || 'code'}
              code={block.content || ''}
              onOpenAsArtifact={onOpenAsArtifact}
            />
          );
        }
        if (block.type === 'heading') {
          const size =
            block.level === 1
              ? 'text-base font-bold text-white'
              : block.level === 2
                ? 'text-[15px] font-semibold text-white'
                : 'text-sm font-semibold text-slate-100';
          return (
            <h4 key={`h-${idx}`} className={`${size} pt-1`}>
              {renderInlineMarkdown(block.content || '')}
            </h4>
          );
        }
        if (block.type === 'ul') {
          return (
            <ul key={`ul-${idx}`} className="space-y-1.5 pl-4 list-disc marker:text-slate-500">
              {(block.items ?? []).map((item, i) => (
                <li key={i} className="leading-relaxed">
                  {renderInlineMarkdown(item)}
                </li>
              ))}
            </ul>
          );
        }
        if (block.type === 'ol') {
          return (
            <ol key={`ol-${idx}`} className="space-y-1.5 pl-5 list-decimal marker:text-slate-400">
              {(block.items ?? []).map((item, i) => (
                <li key={i} className="leading-relaxed">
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
              className="overflow-x-auto rounded-xl border border-white/10 bg-[#080d17]"
            >
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-white/10 bg-[#0d1526]">
                    {block.headers.map((h, hi) => (
                      <th
                        key={hi}
                        className="px-3 py-2 font-semibold text-white whitespace-nowrap"
                        style={hi === 0 ? { color: accentCss } : undefined}
                      >
                        {renderInlineMarkdown(h)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/6">
                  {(block.rows ?? []).map((row, ri) => (
                    <tr key={ri}>
                      {row.map((cell, ci) => (
                        <td key={ci} className="px-3 py-2 text-slate-200 align-top">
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
