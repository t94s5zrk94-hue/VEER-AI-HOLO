import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import PDFDocument from 'pdfkit';
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  Header,
  HeadingLevel,
  Packer,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import * as XLSX from 'xlsx';
import PptxGenJS from 'pptxgenjs';
import JSZip from 'jszip';

export interface GeneratedFileArtifact {
  id: string;
  filename: string;
  title: string;
  format: string;
  mimeType: string;
  sizeBytes: number;
  downloadUrl: string;
  previewUrl: string;
  previewable: boolean;
  summary?: string;
  createdAt: number;
  textPreview?: string;
}

export interface SheetSpec {
  name: string;
  headers: string[];
  rows: Array<Array<string | number | boolean | null>>;
}

export interface SlideSpec {
  title: string;
  subtitle?: string;
  bullets?: string[];
  notes?: string;
  table?: {
    headers: string[];
    rows: string[][];
  };
}

export interface ZipEntrySpec {
  path: string;
  content: string;
}

export interface GenerateFileInput {
  title: string;
  format: string;
  filename?: string;
  subtitle?: string;
  content?: string;
  summary?: string;
  language?: string;
  sheets?: SheetSpec[];
  slides?: SlideSpec[];
  files?: ZipEntrySpec[];
}

interface StoredFileRecord {
  meta: GeneratedFileArtifact;
  buffer: Buffer;
  diskPath?: string;
}

const MAX_STORED_FILES = 60;
const FILE_TTL_MS = 4 * 60 * 60 * 1000;
const TMP_FILE_DIR = path.join(os.tmpdir(), 'veer-generated-files');
const fileStore = new Map<string, StoredFileRecord>();

try {
  fs.mkdirSync(TMP_FILE_DIR, { recursive: true });
} catch {
  // Memory-only store fallback
}

const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
  csv: 'text/csv; charset=utf-8',
  json: 'application/json; charset=utf-8',
  html: 'text/html; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  yaml: 'text/yaml; charset=utf-8',
  yml: 'text/yaml; charset=utf-8',
  sql: 'application/sql; charset=utf-8',
  py: 'text/x-python; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  ts: 'text/typescript; charset=utf-8',
  tsx: 'text/tsx; charset=utf-8',
  jsx: 'text/jsx; charset=utf-8',
  css: 'text/css; charset=utf-8',
  scss: 'text/x-scss; charset=utf-8',
  java: 'text/x-java-source; charset=utf-8',
  c: 'text/x-c; charset=utf-8',
  cpp: 'text/x-c++src; charset=utf-8',
  go: 'text/x-go; charset=utf-8',
  rs: 'text/x-rust; charset=utf-8',
  php: 'application/x-httpd-php; charset=utf-8',
  rb: 'text/x-ruby; charset=utf-8',
  sh: 'application/x-sh; charset=utf-8',
  toml: 'application/toml; charset=utf-8',
  ini: 'text/plain; charset=utf-8',
  kt: 'text/x-kotlin; charset=utf-8',
  swift: 'text/x-swift; charset=utf-8',
  dart: 'application/dart; charset=utf-8',
  env: 'text/plain; charset=utf-8',
};

const PREVIEWABLE_FORMATS = new Set([
  'pdf',
  'html',
  'svg',
  'md',
  'txt',
  'csv',
  'json',
  'xml',
  'yaml',
  'yml',
  'sql',
  'py',
  'js',
  'ts',
  'tsx',
  'jsx',
  'css',
  'scss',
  'java',
  'c',
  'cpp',
  'go',
  'rs',
  'php',
  'rb',
  'sh',
  'toml',
  'ini',
  'kt',
  'swift',
  'dart',
]);

export function normalizeFileFormat(rawFormat: string): string {
  const cleaned = String(rawFormat || 'pdf')
    .trim()
    .toLowerCase()
    .replace(/^\.+/, '')
    .replace(/[^a-z0-9_-]/g, '');

  const aliases: Record<string, string> = {
    word: 'docx',
    doc: 'docx',
    document: 'docx',
    excel: 'xlsx',
    xls: 'xlsx',
    spreadsheet: 'xlsx',
    sheet: 'xlsx',
    powerpoint: 'pptx',
    ppt: 'pptx',
    presentation: 'pptx',
    slides: 'pptx',
    markdown: 'md',
    text: 'txt',
    plaintext: 'txt',
    htm: 'html',
    webpage: 'html',
    archive: 'zip',
    bundle: 'zip',
    python: 'py',
    javascript: 'js',
    typescript: 'ts',
    bash: 'sh',
    shell: 'sh',
    kotlin: 'kt',
    rust: 'rs',
    golang: 'go',
  };

  return aliases[cleaned] || cleaned || 'pdf';
}

function sanitizeBaseFilename(raw: string): string {
  const ascii = raw
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '')
    .slice(0, 64);
  return ascii || 'veer-document';
}

function buildFinalFilename(title: string, requestedFilename: string | undefined, format: string): string {
  const baseRaw = requestedFilename?.trim() || title.trim() || 'veer-document';
  const withoutExt = baseRaw.replace(/\.[a-zA-Z0-9]{1,8}$/, '');
  const safeBase = sanitizeBaseFilename(withoutExt);
  return `${safeBase}.${format}`;
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .trim();
}

function sanitizeForPdf(text: string): string {
  // Replace common symbols & strip astral emoji that break basic TrueType shaping
  return text
    .replace(/[\u{1F000}-\u{1FFFF}]/gu, '')
    .replace(/[\u{2600}-\u{27BF}]/gu, '')
    .replace(/→/g, '->')
    .replace(/←/g, '<-')
    .replace(/•/g, '-')
    .replace(/✓|✔/g, '[OK]')
    .replace(/✗|✘/g, '[X]')
    .replace(/₹/g, 'Rs. ')
    .replace(/\u2014/g, ' - ')
    .replace(/\u2013/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

type MdBlock =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'bullet'; text: string }
  | { type: 'numbered'; index: string; text: string }
  | { type: 'quote'; text: string }
  | { type: 'code'; language: string; code: string }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'hr' };

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  return /^\|?[\s:-]+\|[\s|:-]*$/.test(trimmed) && trimmed.includes('-');
}

function parseTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function parseMarkdownBlocks(raw: string): MdBlock[] {
  const lines = String(raw || '').replace(/\r\n/g, '\n').split('\n');
  const blocks: MdBlock[] = [];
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
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', language: lang, code: codeLines.join('\n') });
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    // Markdown table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = parseTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|')) {
        const row = parseTableRow(lines[i]);
        if (row.some((c) => c.length > 0)) {
          while (row.length < headers.length) row.push('');
          rows.push(row.slice(0, headers.length));
        }
        i++;
      }
      if (headers.length > 0) {
        blocks.push({ type: 'table', headers, rows });
      }
      continue;
    }

    // Headings
    const hMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      const level = Math.min(3, hMatch[1].length) as 1 | 2 | 3;
      blocks.push({ type: 'heading', level, text: hMatch[2].trim() });
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'quote', text: quoteLines.join(' ') });
      continue;
    }

    // Bullet list item
    const bulletMatch = trimmed.match(/^[-*•]\s+(.+)$/);
    if (bulletMatch) {
      blocks.push({ type: 'bullet', text: bulletMatch[1].trim() });
      i++;
      continue;
    }

    // Numbered list item
    const numMatch = trimmed.match(/^(\d+)[.)]\s+(.+)$/);
    if (numMatch) {
      blocks.push({ type: 'numbered', index: numMatch[1], text: numMatch[2].trim() });
      i++;
      continue;
    }

    // Regular paragraph (merge consecutive plain lines)
    const paraLines: string[] = [trimmed];
    i++;
    while (i < lines.length) {
      const next = lines[i].trim();
      if (
        !next ||
        next.startsWith('#') ||
        next.startsWith('```') ||
        next.startsWith('>') ||
        /^[-*•]\s+/.test(next) ||
        /^\d+[.)]\s+/.test(next) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(next) ||
        (next.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(next);
      i++;
    }
    blocks.push({ type: 'paragraph', text: paraLines.join(' ') });
  }

  return blocks;
}

// ---------- PDF FONT DISCOVERY & UNICODE SUPPORT ----------
interface PdfFontPaths {
  latinRegular?: string;
  latinBold?: string;
  gujaratiRegular?: string;
  gujaratiBold?: string;
  devanagariRegular?: string;
  devanagariBold?: string;
  mono?: string;
}

function findFirstExisting(paths: string[]): string | undefined {
  for (const p of paths) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return undefined;
}

const PDF_FONTS: PdfFontPaths = {
  latinRegular: findFirstExisting([
    '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  ]),
  latinBold: findFirstExisting([
    '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  ]),
  gujaratiRegular: findFirstExisting([
    '/usr/share/fonts/truetype/noto/NotoSansGujarati-Regular.ttf',
  ]),
  gujaratiBold: findFirstExisting([
    '/usr/share/fonts/truetype/noto/NotoSansGujarati-Bold.ttf',
  ]),
  devanagariRegular: findFirstExisting([
    '/usr/share/fonts/truetype/noto/NotoSansDevanagari-Regular.ttf',
  ]),
  devanagariBold: findFirstExisting([
    '/usr/share/fonts/truetype/noto/NotoSansDevanagari-Bold.ttf',
  ]),
  mono: findFirstExisting([
    '/usr/share/fonts/truetype/jetbrains-mono/JetBrainsMono-Regular.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
  ]),
};

function detectScriptKind(text: string): 'gu' | 'hi' | 'latin' {
  if (/[\u0A80-\u0AFF]/.test(text)) return 'gu';
  if (/[\u0900-\u097F]/.test(text)) return 'hi';
  return 'latin';
}

async function generatePdfBuffer(input: GenerateFileInput): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 54, bottom: 56, left: 48, right: 48 },
      bufferPages: true,
      info: {
        Title: input.title,
        Author: 'Veer AI',
        Creator: 'Veer AI Document Engine',
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // Register Unicode fonts safely
    const registered = new Set<string>();
    const tryRegister = (name: string, filePath?: string) => {
      if (!filePath) return;
      try {
        doc.registerFont(name, filePath);
        registered.add(name);
      } catch {
        // Fallback to standard font
      }
    };

    tryRegister('Sans', PDF_FONTS.latinRegular);
    tryRegister('Sans-Bold', PDF_FONTS.latinBold);
    tryRegister('Gujarati', PDF_FONTS.gujaratiRegular);
    tryRegister('Gujarati-Bold', PDF_FONTS.gujaratiBold);
    tryRegister('Devanagari', PDF_FONTS.devanagariRegular);
    tryRegister('Devanagari-Bold', PDF_FONTS.devanagariBold);
    tryRegister('Mono', PDF_FONTS.mono);

    const pickFontForScript = (script: 'gu' | 'hi' | 'latin', bold = false): string => {
      if (script === 'gu') {
        if (bold && registered.has('Gujarati-Bold')) return 'Gujarati-Bold';
        if (registered.has('Gujarati')) return 'Gujarati';
      }
      if (script === 'hi') {
        if (bold && registered.has('Devanagari-Bold')) return 'Devanagari-Bold';
        if (registered.has('Devanagari')) return 'Devanagari';
      }
      if (bold && registered.has('Sans-Bold')) return 'Sans-Bold';
      if (registered.has('Sans')) return 'Sans';
      return bold ? 'Helvetica-Bold' : 'Helvetica';
    };

    const pickFont = (text: string, bold = false): string =>
      pickFontForScript(detectScriptKind(text), bold);

    const splitScriptRuns = (text: string): Array<{ text: string; script: 'gu' | 'hi' | 'latin' }> => {
      const runs: Array<{ text: string; script: 'gu' | 'hi' | 'latin' }> = [];
      let curText = '';
      let curScript: 'gu' | 'hi' | 'latin' | null = null;
      for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0;
        let chScript: 'gu' | 'hi' | 'latin' | 'neutral' = 'latin';
        if (code >= 0x0a80 && code <= 0x0aff) chScript = 'gu';
        else if (code >= 0x0900 && code <= 0x097f) chScript = 'hi';
        else if (/[\s0-9.,:;!?()[\]{}/\-+'"%]/.test(ch)) chScript = 'neutral';

        const effective: 'gu' | 'hi' | 'latin' =
          chScript === 'neutral' ? (curScript ?? 'latin') : chScript;

        if (curScript === null) {
          curScript = effective;
          curText = ch;
        } else if (effective === curScript) {
          curText += ch;
        } else {
          runs.push({ text: curText, script: curScript });
          curScript = effective;
          curText = ch;
        }
      }
      if (curText && curScript) {
        runs.push({ text: curText, script: curScript });
      }
      return runs;
    };

    const drawMixedText = (
      text: string,
      x: number,
      y: number,
      fontSize: number,
      color: string,
      bold: boolean,
      options: PDFKit.Mixins.TextOptions,
    ) => {
      const runs = splitScriptRuns(text);
      if (runs.length <= 1) {
        doc
          .fillColor(color)
          .font(pickFont(text, bold))
          .fontSize(fontSize)
          .text(text, x, y, options);
        return;
      }
      doc.fillColor(color).fontSize(fontSize);
      runs.forEach((run, idx) => {
        const isFirst = idx === 0;
        const isLast = idx === runs.length - 1;
        doc.font(pickFontForScript(run.script, bold));
        if (isFirst) {
          doc.text(run.text, x, y, { ...options, continued: !isLast });
        } else {
          doc.text(run.text, { ...options, continued: !isLast });
        }
      });
    };

    const pageWidth = doc.page.width;
    const contentWidth = pageWidth - doc.page.margins.left - doc.page.margins.right;

    // Executive Dark Header Banner
    const bannerHeight = input.subtitle ? 96 : 78;
    doc.save();
    doc.rect(0, 0, pageWidth, bannerHeight).fill('#0B1220');
    doc.rect(0, bannerHeight - 4, pageWidth, 4).fill('#38BDF8');
    doc.restore();

    const cleanTitle = sanitizeForPdf(stripInlineMarkdown(input.title || 'Veer AI Document'));
    drawMixedText(cleanTitle, doc.page.margins.left, 24, 20, '#FFFFFF', true, {
      width: contentWidth - 90,
      ellipsis: true,
    });

    if (input.subtitle) {
      const cleanSub = sanitizeForPdf(stripInlineMarkdown(input.subtitle));
      drawMixedText(cleanSub, doc.page.margins.left, 56, 10.5, '#94A3B8', false, {
        width: contentWidth - 90,
      });
    }

    // Date badge on top-right of banner
    const dateLabel = new Intl.DateTimeFormat('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).format(new Date());
    doc
      .fillColor('#38BDF8')
      .font(registered.has('Sans-Bold') ? 'Sans-Bold' : 'Helvetica-Bold')
      .fontSize(9)
      .text('VEER AI', pageWidth - doc.page.margins.right - 90, 26, {
        width: 90,
        align: 'right',
      });
    doc
      .fillColor('#CBD5E1')
      .font(registered.has('Sans') ? 'Sans' : 'Helvetica')
      .fontSize(8.5)
      .text(dateLabel, pageWidth - doc.page.margins.right - 90, 40, {
        width: 90,
        align: 'right',
      });

    doc.x = doc.page.margins.left;
    doc.y = bannerHeight + 20;

    // Build blocks from content + optional sheets
    const blocks = parseMarkdownBlocks(input.content || '');
    if (input.sheets && input.sheets.length > 0 && !blocks.some((b) => b.type === 'table')) {
      for (const sheet of input.sheets) {
        blocks.push({ type: 'heading', level: 2, text: sheet.name });
        blocks.push({
          type: 'table',
          headers: sheet.headers.map(String),
          rows: sheet.rows.map((r) => r.map((c) => (c == null ? '' : String(c)))),
        });
      }
    }

    const ensureSpace = (needed: number) => {
      const bottomLimit = doc.page.height - doc.page.margins.bottom - 18;
      if (doc.y + needed > bottomLimit) {
        doc.addPage();
        doc.x = doc.page.margins.left;
        doc.y = doc.page.margins.top;
      }
    };

    for (const block of blocks) {
      if (block.type === 'hr') {
        ensureSpace(20);
        doc
          .moveTo(doc.page.margins.left, doc.y + 6)
          .lineTo(pageWidth - doc.page.margins.right, doc.y + 6)
          .strokeColor('#E2E8F0')
          .lineWidth(1)
          .stroke();
        doc.y += 16;
        continue;
      }

      if (block.type === 'heading') {
        const text = sanitizeForPdf(stripInlineMarkdown(block.text));
        const fontSize = block.level === 1 ? 16 : block.level === 2 ? 13.5 : 11.5;
        ensureSpace(fontSize + 24);
        doc.y += block.level === 1 ? 10 : 7;
        drawMixedText(text, doc.page.margins.left, doc.y, fontSize, '#0F172A', true, {
          width: contentWidth,
        });
        if (block.level <= 2) {
          doc
            .moveTo(doc.page.margins.left, doc.y + 2)
            .lineTo(doc.page.margins.left + Math.min(180, contentWidth), doc.y + 2)
            .strokeColor(block.level === 1 ? '#0284C7' : '#CBD5E1')
            .lineWidth(block.level === 1 ? 1.5 : 0.8)
            .stroke();
          doc.y += 7;
        } else {
          doc.y += 4;
        }
        continue;
      }

      if (block.type === 'paragraph') {
        const text = sanitizeForPdf(stripInlineMarkdown(block.text));
        if (!text) continue;
        ensureSpace(28);
        drawMixedText(text, doc.page.margins.left, doc.y, 10.5, '#1E293B', false, {
          width: contentWidth,
          lineGap: 3.5,
        });
        doc.y += 7;
        continue;
      }

      if (block.type === 'bullet') {
        const text = sanitizeForPdf(stripInlineMarkdown(block.text));
        if (!text) continue;
        ensureSpace(22);
        const startY = doc.y;
        doc
          .fillColor('#0284C7')
          .circle(doc.page.margins.left + 7, startY + 6, 2.3)
          .fill();
        drawMixedText(text, doc.page.margins.left + 18, startY, 10.2, '#1E293B', false, {
          width: contentWidth - 18,
          lineGap: 3,
        });
        doc.y += 4;
        continue;
      }

      if (block.type === 'numbered') {
        const text = sanitizeForPdf(stripInlineMarkdown(block.text));
        if (!text) continue;
        ensureSpace(22);
        const startY = doc.y;
        doc
          .fillColor('#0284C7')
          .font(registered.has('Sans-Bold') ? 'Sans-Bold' : 'Helvetica-Bold')
          .fontSize(10)
          .text(`${block.index}.`, doc.page.margins.left + 2, startY, {
            width: 22,
          });
        drawMixedText(text, doc.page.margins.left + 24, startY, 10.2, '#1E293B', false, {
          width: contentWidth - 24,
          lineGap: 3,
        });
        doc.y += 4;
        continue;
      }

      if (block.type === 'quote') {
        const text = sanitizeForPdf(stripInlineMarkdown(block.text));
        if (!text) continue;
        const fontName = pickFont(text, false);
        doc.font(fontName).fontSize(10);
        const textH = doc.heightOfString(text, { width: contentWidth - 28, lineGap: 3 });
        const boxH = textH + 16;
        ensureSpace(boxH + 10);
        const y0 = doc.y;
        doc.save();
        doc.rect(doc.page.margins.left, y0, contentWidth, boxH).fill('#F1F5F9');
        doc.rect(doc.page.margins.left, y0, 3.5, boxH).fill('#0284C7');
        doc.restore();
        drawMixedText(text, doc.page.margins.left + 14, y0 + 8, 10, '#334155', false, {
          width: contentWidth - 24,
          lineGap: 3,
        });
        doc.y = y0 + boxH + 8;
        continue;
      }

      if (block.type === 'code') {
        const cleanCode = block.code.replace(/\t/g, '  ');
        const monoFont = registered.has('Mono') ? 'Mono' : 'Courier';
        const codeLines = cleanCode.split('\n');
        const maxChunkLines = 32;
        for (let offset = 0; offset < codeLines.length; offset += maxChunkLines) {
          const chunkText = codeLines.slice(offset, offset + maxChunkLines).join('\n');
          doc.font(monoFont).fontSize(8.5);
          const textH = doc.heightOfString(chunkText, {
            width: contentWidth - 20,
            lineGap: 2,
          });
          const boxH = textH + 16;
          ensureSpace(Math.min(boxH + 8, 220));
          const y0 = doc.y;
          doc.save();
          doc
            .roundedRect(doc.page.margins.left, y0, contentWidth, boxH, 4)
            .fill('#0F172A');
          doc.restore();
          doc
            .fillColor('#E2E8F0')
            .font(monoFont)
            .fontSize(8.5)
            .text(chunkText, doc.page.margins.left + 10, y0 + 8, {
              width: contentWidth - 20,
              lineGap: 2,
            });
          doc.y = y0 + boxH + 8;
        }
        continue;
      }

      if (block.type === 'table') {
        const colCount = Math.max(1, block.headers.length);
        const colWidth = contentWidth / colCount;
        const padX = 6;
        const padY = 6;

        const renderTableHeader = () => {
          let maxH = 22;
          const cleanHeaders = block.headers.map((h) => sanitizeForPdf(stripInlineMarkdown(h)));
          cleanHeaders.forEach((h) => {
            doc.font(pickFont(h, true)).fontSize(9);
            const hgt = doc.heightOfString(h || ' ', { width: colWidth - padX * 2 });
            if (hgt + padY * 2 > maxH) maxH = hgt + padY * 2;
          });
          ensureSpace(maxH + 24);
          const y0 = doc.y;
          doc.save();
          doc.rect(doc.page.margins.left, y0, contentWidth, maxH).fill('#0F172A');
          doc.restore();
          cleanHeaders.forEach((h, cIdx) => {
            const x = doc.page.margins.left + cIdx * colWidth;
            drawMixedText(h, x + padX, y0 + padY, 9, '#FFFFFF', true, {
              width: colWidth - padX * 2,
            });
          });
          doc.y = y0 + maxH;
        };

        renderTableHeader();

        block.rows.forEach((row, rIdx) => {
          const cleanCells = block.headers.map((_, cIdx) =>
            sanitizeForPdf(stripInlineMarkdown(row[cIdx] ?? '')),
          );
          let rowH = 20;
          cleanCells.forEach((cell) => {
            doc.font(pickFont(cell, false)).fontSize(9);
            const hgt = doc.heightOfString(cell || ' ', { width: colWidth - padX * 2 });
            if (hgt + padY * 2 > rowH) rowH = hgt + padY * 2;
          });

          const bottomLimit = doc.page.height - doc.page.margins.bottom - 18;
          if (doc.y + rowH > bottomLimit) {
            doc.addPage();
            doc.x = doc.page.margins.left;
            doc.y = doc.page.margins.top;
            renderTableHeader();
          }

          const y0 = doc.y;
          doc.save();
          doc
            .rect(doc.page.margins.left, y0, contentWidth, rowH)
            .fill(rIdx % 2 === 0 ? '#FFFFFF' : '#F8FAFC');
          doc
            .rect(doc.page.margins.left, y0, contentWidth, rowH)
            .strokeColor('#E2E8F0')
            .lineWidth(0.5)
            .stroke();
          doc.restore();

          cleanCells.forEach((cell, cIdx) => {
            const x = doc.page.margins.left + cIdx * colWidth;
            drawMixedText(cell, x + padX, y0 + padY, 9, '#1E293B', false, {
              width: colWidth - padX * 2,
            });
          });
          doc.y = y0 + rowH;
        });

        doc.y += 10;
      }
    }

    // Add page footers to every page
    const range = doc.bufferedPageRange();
    for (let p = range.start; p < range.start + range.count; p++) {
      doc.switchToPage(p);
      const footerY = doc.page.height - 34;
      doc
        .moveTo(doc.page.margins.left, footerY - 6)
        .lineTo(pageWidth - doc.page.margins.right, footerY - 6)
        .strokeColor('#E2E8F0')
        .lineWidth(0.6)
        .stroke();
      doc
        .fillColor('#64748B')
        .font(registered.has('Sans') ? 'Sans' : 'Helvetica')
        .fontSize(8.5)
        .text('Generated by Veer AI', doc.page.margins.left, footerY, {
          width: contentWidth / 2,
          lineBreak: false,
        });
      doc
        .fillColor('#64748B')
        .font(registered.has('Sans') ? 'Sans' : 'Helvetica')
        .fontSize(8.5)
        .text(
          `Page ${p + 1} of ${range.count}`,
          doc.page.margins.left + contentWidth / 2,
          footerY,
          {
            width: contentWidth / 2,
            align: 'right',
            lineBreak: false,
          },
        );
    }

    doc.end();
  });
}

// ---------- DOCX GENERATOR ----------
function parseInlineTextRuns(text: string): TextRun[] {
  const runs: TextRun[] = [];
  const regex = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      runs.push(new TextRun({ text: text.slice(lastIndex, match.index), size: 22 }));
    }
    const token = match[0];
    if (token.startsWith('**')) {
      runs.push(new TextRun({ text: token.slice(2, -2), bold: true, size: 22 }));
    } else if (token.startsWith('`')) {
      runs.push(
        new TextRun({
          text: token.slice(1, -1),
          font: 'Courier New',
          size: 20,
          color: '0369A1',
        }),
      );
    } else if (token.startsWith('*')) {
      runs.push(new TextRun({ text: token.slice(1, -1), italics: true, size: 22 }));
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    runs.push(new TextRun({ text: text.slice(lastIndex), size: 22 }));
  }
  return runs.length > 0 ? runs : [new TextRun({ text, size: 22 })];
}

async function generateDocxBuffer(input: GenerateFileInput): Promise<Buffer> {
  const children: Array<Paragraph | Table> = [];

  children.push(
    new Paragraph({
      heading: HeadingLevel.TITLE,
      spacing: { after: 120 },
      children: [
        new TextRun({
          text: stripInlineMarkdown(input.title || 'Veer AI Document'),
          bold: true,
          size: 40,
          color: '0F172A',
        }),
      ],
    }),
  );

  if (input.subtitle) {
    children.push(
      new Paragraph({
        spacing: { after: 220 },
        children: [
          new TextRun({
            text: stripInlineMarkdown(input.subtitle),
            italics: true,
            size: 22,
            color: '475569',
          }),
        ],
      }),
    );
  }

  const blocks = parseMarkdownBlocks(input.content || '');
  if (input.sheets && input.sheets.length > 0 && !blocks.some((b) => b.type === 'table')) {
    for (const sheet of input.sheets) {
      blocks.push({ type: 'heading', level: 2, text: sheet.name });
      blocks.push({
        type: 'table',
        headers: sheet.headers.map(String),
        rows: sheet.rows.map((r) => r.map((c) => (c == null ? '' : String(c)))),
      });
    }
  }

  for (const block of blocks) {
    if (block.type === 'heading') {
      const levelMap = {
        1: HeadingLevel.HEADING_1,
        2: HeadingLevel.HEADING_2,
        3: HeadingLevel.HEADING_3,
      } as const;
      children.push(
        new Paragraph({
          heading: levelMap[block.level],
          spacing: { before: 240, after: 100 },
          children: [
            new TextRun({
              text: stripInlineMarkdown(block.text),
              bold: true,
              color: block.level === 1 ? '0369A1' : '0F172A',
              size: block.level === 1 ? 30 : block.level === 2 ? 26 : 23,
            }),
          ],
        }),
      );
    } else if (block.type === 'paragraph') {
      children.push(
        new Paragraph({
          spacing: { after: 140 },
          children: parseInlineTextRuns(block.text),
        }),
      );
    } else if (block.type === 'bullet') {
      children.push(
        new Paragraph({
          bullet: { level: 0 },
          spacing: { after: 80 },
          children: parseInlineTextRuns(block.text),
        }),
      );
    } else if (block.type === 'numbered') {
      children.push(
        new Paragraph({
          spacing: { after: 80 },
          indent: { left: 360 },
          children: [
            new TextRun({ text: `${block.index}. `, bold: true, color: '0369A1', size: 22 }),
            ...parseInlineTextRuns(block.text),
          ],
        }),
      );
    } else if (block.type === 'quote') {
      children.push(
        new Paragraph({
          spacing: { before: 120, after: 140 },
          indent: { left: 360 },
          border: {
            left: { style: BorderStyle.SINGLE, size: 18, color: '0284C7', space: 10 },
          },
          shading: { type: ShadingType.CLEAR, fill: 'F1F5F9' },
          children: [
            new TextRun({
              text: stripInlineMarkdown(block.text),
              italics: true,
              color: '334155',
              size: 21,
            }),
          ],
        }),
      );
    } else if (block.type === 'code') {
      for (const line of block.code.split('\n')) {
        children.push(
          new Paragraph({
            spacing: { after: 20 },
            shading: { type: ShadingType.CLEAR, fill: 'F1F5F9' },
            children: [
              new TextRun({
                text: line || ' ',
                font: 'Courier New',
                size: 18,
                color: '0F172A',
              }),
            ],
          }),
        );
      }
    } else if (block.type === 'table') {
      const headerRow = new TableRow({
        tableHeader: true,
        children: block.headers.map(
          (h) =>
            new TableCell({
              shading: { type: ShadingType.CLEAR, fill: '0F172A' },
              children: [
                new Paragraph({
                  children: [
                    new TextRun({
                      text: stripInlineMarkdown(h),
                      bold: true,
                      color: 'FFFFFF',
                      size: 20,
                    }),
                  ],
                }),
              ],
            }),
        ),
      });

      const bodyRows = block.rows.map(
        (row, rIdx) =>
          new TableRow({
            children: block.headers.map((_, cIdx) => {
              const cellText = stripInlineMarkdown(row[cIdx] ?? '');
              return new TableCell({
                shading:
                  rIdx % 2 === 1
                    ? { type: ShadingType.CLEAR, fill: 'F8FAFC' }
                    : undefined,
                children: [
                  new Paragraph({
                    children: [new TextRun({ text: cellText, size: 20, color: '1E293B' })],
                  }),
                ],
              });
            }),
          }),
      );

      children.push(
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: [headerRow, ...bodyRows],
        }),
      );
      children.push(new Paragraph({ spacing: { after: 140 }, children: [] }));
    }
  }

  const doc = new Document({
    creator: 'Veer AI',
    title: input.title,
    sections: [
      {
        headers: {
          default: new Header({
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: [
                  new TextRun({ text: 'Veer AI Document', size: 17, color: '94A3B8' }),
                ],
              }),
            ],
          }),
        },
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [
                  new TextRun({ text: 'Page ', size: 18, color: '64748B' }),
                  new TextRun({ children: [PageNumber.CURRENT], size: 18, color: '64748B' }),
                  new TextRun({ text: ' of ', size: 18, color: '64748B' }),
                  new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 18, color: '64748B' }),
                ],
              }),
            ],
          }),
        },
        children,
      },
    ],
  });

  return Buffer.from(await Packer.toBuffer(doc));
}

// ---------- EXCEL (XLSX) & CSV EXTRACTION ----------
function parseScalarCell(val: unknown): string | number | boolean {
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  const s = String(val ?? '').trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return s;
}

function extractSheetsFromInput(input: GenerateFileInput): SheetSpec[] {
  if (input.sheets && input.sheets.length > 0) {
    return input.sheets.map((s, idx) => ({
      name: (s.name || `Sheet ${idx + 1}`).replace(/[\\/*?:[\]]/g, '').slice(0, 31) || `Sheet ${idx + 1}`,
      headers: s.headers.map(String),
      rows: s.rows,
    }));
  }

  const raw = (input.content || '').trim();

  // 1. Try JSON array of objects
  if (raw.startsWith('[') || raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      const arr = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.data)
          ? parsed.data
          : Array.isArray(parsed?.rows)
            ? parsed.rows
            : null;
      if (arr && arr.length > 0 && typeof arr[0] === 'object' && arr[0] !== null) {
        const headerSet = new Set<string>();
        arr.forEach((item: Record<string, unknown>) =>
          Object.keys(item).forEach((k) => headerSet.add(k)),
        );
        const headers = Array.from(headerSet);
        const rows = arr.map((item: Record<string, unknown>) =>
          headers.map((h) => {
            const v = item[h];
            return typeof v === 'object' && v !== null ? JSON.stringify(v) : (v as string | number | boolean | null) ?? '';
          }),
        );
        return [{ name: 'Data', headers, rows }];
      }
    } catch {
      // Fall through to markdown/csv parsing
    }
  }

  // 2. Extract Markdown tables
  const blocks = parseMarkdownBlocks(raw);
  const tableSheets: SheetSpec[] = [];
  let lastHeading = input.title || 'Data';
  for (const b of blocks) {
    if (b.type === 'heading') {
      lastHeading = stripInlineMarkdown(b.text);
    } else if (b.type === 'table') {
      tableSheets.push({
        name: lastHeading.replace(/[\\/*?:[\]]/g, '').slice(0, 28) || `Table ${tableSheets.length + 1}`,
        headers: b.headers.map(stripInlineMarkdown),
        rows: b.rows.map((r) => r.map((c) => parseScalarCell(stripInlineMarkdown(c)))),
      });
    }
  }
  if (tableSheets.length > 0) return tableSheets;

  // 3. Parse CSV-like lines if commas present consistently
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length >= 2 && lines[0].includes(',') && lines[1].includes(',')) {
    const parseCsvLine = (line: string): string[] => {
      const out: string[] = [];
      let cur = '';
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQuotes && line[i + 1] === '"') {
            cur += '"';
            i++;
          } else {
            inQuotes = !inQuotes;
          }
        } else if (ch === ',' && !inQuotes) {
          out.push(cur.trim());
          cur = '';
        } else {
          cur += ch;
        }
      }
      out.push(cur.trim());
      return out;
    };
    const headers = parseCsvLine(lines[0]);
    const rows = lines.slice(1).map((l) => parseCsvLine(l).map(parseScalarCell));
    return [{ name: 'Sheet1', headers, rows }];
  }

  // 4. Fallback: Convert structured sections/bullets/paragraphs into clean tabular rows
  const fallbackRows: Array<Array<string | number>> = [];
  let section = input.title || 'Overview';
  let idx = 1;
  for (const b of blocks) {
    if (b.type === 'heading') {
      section = stripInlineMarkdown(b.text);
    } else if (b.type === 'bullet' || b.type === 'numbered' || b.type === 'paragraph' || b.type === 'quote') {
      const clean = stripInlineMarkdown(b.text);
      const colonIdx = clean.indexOf(':');
      if (colonIdx > 1 && colonIdx < 48) {
        fallbackRows.push([
          idx++,
          section,
          clean.slice(0, colonIdx).trim(),
          clean.slice(colonIdx + 1).trim(),
        ]);
      } else {
        fallbackRows.push([idx++, section, 'Note', clean]);
      }
    }
  }

  return [
    {
      name: 'Summary',
      headers: ['#', 'Section', 'Item', 'Details'],
      rows: fallbackRows.length > 0 ? fallbackRows : [[1, input.title, 'Content', raw || 'No data']],
    },
  ];
}

function generateXlsxBuffer(input: GenerateFileInput): Buffer {
  const wb = XLSX.utils.book_new();
  const sheets = extractSheetsFromInput(input);
  const usedNames = new Set<string>();

  for (const sheet of sheets) {
    const aoa: Array<Array<string | number | boolean | null>> = [
      sheet.headers,
      ...sheet.rows.map((r) => r.map(parseScalarCell)),
    ];
    const ws = XLSX.utils.aoa_to_sheet(aoa);

    // Auto-calculate clean column widths
    const colWidths = sheet.headers.map((h, cIdx) => {
      let maxLen = String(h).length;
      for (const row of sheet.rows) {
        const len = String(row[cIdx] ?? '').length;
        if (len > maxLen) maxLen = len;
      }
      return { wch: Math.min(54, Math.max(12, maxLen + 4)) };
    });
    ws['!cols'] = colWidths;

    let sheetName = sheet.name || 'Sheet';
    let suffix = 2;
    while (usedNames.has(sheetName.toLowerCase())) {
      sheetName = `${sheet.name.slice(0, 27)}_${suffix++}`;
    }
    usedNames.add(sheetName.toLowerCase());

    XLSX.utils.book_append_sheet(wb, ws, sheetName);
  }

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

function escapeCsvCell(val: unknown): string {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function generateCsvBuffer(input: GenerateFileInput): Buffer {
  const sheets = extractSheetsFromInput(input);
  const first = sheets[0];
  const lines = [
    first.headers.map(escapeCsvCell).join(','),
    ...first.rows.map((r) => first.headers.map((_, i) => escapeCsvCell(r[i] ?? '')).join(',')),
  ];
  // UTF-8 BOM ensures Excel opens Gujarati & Hindi characters cleanly
  return Buffer.from(`\uFEFF${lines.join('\r\n')}`, 'utf-8');
}

// ---------- POWERPOINT (PPTX) GENERATOR ----------
function extractSlidesFromInput(input: GenerateFileInput): SlideSpec[] {
  if (input.slides && input.slides.length > 0) {
    return input.slides;
  }

  const blocks = parseMarkdownBlocks(input.content || '');
  const slides: SlideSpec[] = [];
  let current: SlideSpec | null = null;

  const pushCurrent = () => {
    if (current && ((current.bullets && current.bullets.length > 0) || current.table || current.subtitle)) {
      slides.push(current);
    }
  };

  for (const b of blocks) {
    if (b.type === 'hr') {
      pushCurrent();
      current = null;
      continue;
    }
    if (b.type === 'heading' && b.level <= 2) {
      pushCurrent();
      current = { title: stripInlineMarkdown(b.text), bullets: [] };
      continue;
    }
    if (!current) {
      current = { title: stripInlineMarkdown(input.title || 'Overview'), bullets: [] };
    }
    if (b.type === 'heading' && b.level === 3) {
      current.bullets = current.bullets || [];
      current.bullets.push(stripInlineMarkdown(b.text));
    } else if (b.type === 'bullet' || b.type === 'numbered' || b.type === 'paragraph' || b.type === 'quote') {
      const txt = stripInlineMarkdown(b.text);
      if (txt) {
        current.bullets = current.bullets || [];
        current.bullets.push(txt);
        // Auto-split dense slides so text never overflows
        if (current.bullets.length >= 6) {
          pushCurrent();
          current = { title: `${current.title} (cont.)`, bullets: [] };
        }
      }
    } else if (b.type === 'table') {
      if (current.bullets && current.bullets.length > 0) {
        pushCurrent();
        current = { title: current.title, table: { headers: b.headers.map(stripInlineMarkdown), rows: b.rows.map((r) => r.map(stripInlineMarkdown)) } };
      } else {
        current.table = {
          headers: b.headers.map(stripInlineMarkdown),
          rows: b.rows.map((r) => r.map(stripInlineMarkdown)),
        };
      }
      pushCurrent();
      current = null;
    }
  }
  pushCurrent();

  if (slides.length === 0) {
    slides.push({
      title: input.title || 'Summary',
      bullets: [(input.content || 'Generated by Veer AI').slice(0, 400)],
    });
  }

  return slides;
}

async function generatePptxBuffer(input: GenerateFileInput): Promise<Buffer> {
  const PptxCtor =
    (PptxGenJS as unknown as { default?: typeof PptxGenJS }).default || PptxGenJS;
  const pptx = new PptxCtor();
  pptx.layout = 'LAYOUT_WIDE'; // 13.33 x 7.5 in
  pptx.author = 'Veer AI';
  pptx.title = input.title;

  // Slide 1: Cover Slide
  const cover = pptx.addSlide();
  cover.background = { color: '0B1220' };
  cover.addShape('rect', {
    x: 0,
    y: 0,
    w: 13.33,
    h: 0.14,
    fill: { color: '38BDF8' },
  });
  cover.addText('VEER AI PRESENTATION', {
    x: 0.9,
    y: 1.4,
    w: 11.5,
    h: 0.45,
    fontSize: 13,
    bold: true,
    color: '38BDF8',
    charSpacing: 3,
  });
  cover.addText(stripInlineMarkdown(input.title || 'Veer AI Deck'), {
    x: 0.9,
    y: 2.0,
    w: 11.5,
    h: 2.2,
    fontSize: 38,
    bold: true,
    color: 'FFFFFF',
    valign: 'top',
  });
  if (input.subtitle || input.summary) {
    cover.addText(stripInlineMarkdown(input.subtitle || input.summary || ''), {
      x: 0.9,
      y: 4.3,
      w: 10.8,
      h: 1.2,
      fontSize: 18,
      color: 'CBD5E1',
    });
  }
  cover.addText(
    new Intl.DateTimeFormat('en-IN', {
      day: '2-digit',
      month: 'long',
      year: 'numeric',
    }).format(new Date()),
    {
      x: 0.9,
      y: 6.5,
      w: 6,
      h: 0.4,
      fontSize: 12,
      color: '94A3B8',
    },
  );

  // Content Slides
  const slides = extractSlidesFromInput(input);
  slides.forEach((spec, idx) => {
    const slide = pptx.addSlide();
    slide.background = { color: '0F172A' };

    // Top bar
    slide.addShape('rect', {
      x: 0,
      y: 0,
      w: 13.33,
      h: 0.08,
      fill: { color: '38BDF8' },
    });

    slide.addText(stripInlineMarkdown(spec.title), {
      x: 0.8,
      y: 0.45,
      w: 11.7,
      h: 0.85,
      fontSize: 26,
      bold: true,
      color: 'FFFFFF',
    });

    slide.addShape('rect', {
      x: 0.8,
      y: 1.32,
      w: 2.2,
      h: 0.04,
      fill: { color: '38BDF8' },
    });

    if (spec.table && spec.table.headers.length > 0) {
      const tableRows = [
        spec.table.headers.map((h) => ({
          text: h,
          options: { bold: true, color: 'FFFFFF', fill: { color: '0284C7' }, fontSize: 12 },
        })),
        ...spec.table.rows.slice(0, 9).map((r, rIdx) =>
          spec.table!.headers.map((_, cIdx) => ({
            text: r[cIdx] ?? '',
            options: {
              color: 'E2E8F0',
              fill: { color: rIdx % 2 === 0 ? '1E293B' : '162032' },
              fontSize: 11.5,
            },
          })),
        ),
      ];
      slide.addTable(tableRows, {
        x: 0.8,
        y: 1.65,
        w: 11.7,
        border: { pt: 0.5, color: '334155' },
        valign: 'middle',
      });
    } else if (spec.bullets && spec.bullets.length > 0) {
      slide.addText(
        spec.bullets.slice(0, 7).map((b) => ({
          text: b.slice(0, 220),
          options: {
            bullet: { code: '2022', color: '38BDF8' },
            color: 'E2E8F0',
            fontSize: 17,
            paraSpaceAfter: 12,
          },
        })),
        {
          x: 0.9,
          y: 1.7,
          w: 11.5,
          h: 5.0,
          valign: 'top',
        },
      );
    }

    if (spec.notes) {
      slide.addNotes(spec.notes);
    }

    slide.addText(`Veer AI  ·  Slide ${idx + 2} of ${slides.length + 1}`, {
      x: 0.8,
      y: 6.95,
      w: 11.7,
      h: 0.35,
      fontSize: 10,
      color: '64748B',
      align: 'right',
    });
  });

  const out = await pptx.write({ outputType: 'nodebuffer' });
  return Buffer.isBuffer(out) ? out : Buffer.from(out as Uint8Array);
}

// ---------- HTML GENERATOR ----------
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function generateHtmlBuffer(input: GenerateFileInput): Buffer {
  const raw = (input.content || '').trim();
  if (/^<!doctype\s+html|^<html/i.test(raw)) {
    return Buffer.from(raw, 'utf-8');
  }

  const blocks = parseMarkdownBlocks(raw);
  const bodyParts: string[] = [];

  for (const b of blocks) {
    if (b.type === 'heading') {
      bodyParts.push(`<h${b.level}>${escapeHtml(stripInlineMarkdown(b.text))}</h${b.level}>`);
    } else if (b.type === 'paragraph') {
      bodyParts.push(`<p>${escapeHtml(stripInlineMarkdown(b.text))}</p>`);
    } else if (b.type === 'bullet') {
      bodyParts.push(`<ul><li>${escapeHtml(stripInlineMarkdown(b.text))}</li></ul>`);
    } else if (b.type === 'numbered') {
      bodyParts.push(`<p><strong>${escapeHtml(b.index)}.</strong> ${escapeHtml(stripInlineMarkdown(b.text))}</p>`);
    } else if (b.type === 'quote') {
      bodyParts.push(`<blockquote>${escapeHtml(stripInlineMarkdown(b.text))}</blockquote>`);
    } else if (b.type === 'code') {
      bodyParts.push(`<pre><code>${escapeHtml(b.code)}</code></pre>`);
    } else if (b.type === 'hr') {
      bodyParts.push('<hr/>');
    } else if (b.type === 'table') {
      const ths = b.headers.map((h) => `<th>${escapeHtml(stripInlineMarkdown(h))}</th>`).join('');
      const trs = b.rows
        .map(
          (r) =>
            `<tr>${b.headers
              .map((_, i) => `<td>${escapeHtml(stripInlineMarkdown(r[i] ?? ''))}</td>`)
              .join('')}</tr>`,
        )
        .join('');
      bodyParts.push(`<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
    }
  }

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(input.title)}</title>
  <style>
    :root { color-scheme: light; }
    body { font-family: system-ui, -apple-system, 'Noto Sans Gujarati', 'Noto Sans Devanagari', sans-serif; margin: 0; background: #f8fafc; color: #0f172a; line-height: 1.65; }
    .page { max-width: 860px; margin: 32px auto; background: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 12px 40px rgba(15,23,42,0.08); border: 1px solid #e2e8f0; }
    header { background: #0b1220; color: #fff; padding: 32px 36px; border-bottom: 4px solid #38bdf8; }
    header h1 { margin: 0; font-size: 26px; }
    header p { margin: 8px 0 0; color: #94a3b8; font-size: 14px; }
    main { padding: 32px 36px; }
    h1, h2, h3 { color: #0f172a; margin-top: 24px; }
    h2 { border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; color: #0369a1; }
    table { width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 14px; }
    th { background: #0f172a; color: #fff; text-align: left; padding: 10px 12px; }
    td { border: 1px solid #e2e8f0; padding: 9px 12px; }
    tr:nth-child(even) td { background: #f8fafc; }
    blockquote { margin: 14px 0; padding: 12px 16px; border-left: 4px solid #0284c7; background: #f1f5f9; color: #334155; }
    pre { background: #0f172a; color: #e2e8f0; padding: 14px 16px; border-radius: 10px; overflow-x: auto; font-size: 13px; }
    footer { padding: 16px 36px; border-top: 1px solid #e2e8f0; color: #64748b; font-size: 12px; display: flex; justify-content: space-between; }
    @media print { body { background: #fff; } .page { box-shadow: none; border: none; margin: 0; } }
  </style>
</head>
<body>
  <div class="page">
    <header>
      <h1>${escapeHtml(input.title)}</h1>
      ${input.subtitle ? `<p>${escapeHtml(input.subtitle)}</p>` : ''}
    </header>
    <main>${bodyParts.join('\n')}</main>
    <footer><span>Generated by Veer AI</span><span>${new Date().toLocaleDateString('en-IN')}</span></footer>
  </div>
</body>
</html>`;

  return Buffer.from(html, 'utf-8');
}

// ---------- ZIP GENERATOR ----------
async function generateZipBuffer(input: GenerateFileInput): Promise<Buffer> {
  const zip = new JSZip();

  if (input.files && input.files.length > 0) {
    for (const f of input.files) {
      const safePath = f.path.replace(/^[/\\]+/, '').replace(/\.\./g, '');
      if (safePath) {
        zip.file(safePath, f.content ?? '');
      }
    }
  } else {
    const raw = (input.content || '').trim();
    // Try extracting fenced code blocks with file headers
    const blocks = parseMarkdownBlocks(raw);
    let addedCode = 0;
    let lastHeading = '';
    for (const b of blocks) {
      if (b.type === 'heading') {
        lastHeading = stripInlineMarkdown(b.text);
      } else if (b.type === 'code') {
        const ext = normalizeFileFormat(b.language || 'txt');
        const fname =
          lastHeading && /\.[a-z0-9]{1,6}$/i.test(lastHeading)
            ? lastHeading.replace(/[^a-zA-Z0-9._/-]/g, '')
            : `file-${++addedCode}.${ext}`;
        zip.file(fname, b.code);
      }
    }
    zip.file('README.md', `# ${input.title}\n\n${raw}`);
  }

  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// ---------- JSON GENERATOR ----------
function generateJsonBuffer(input: GenerateFileInput): Buffer {
  const raw = (input.content || '').trim();
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      return Buffer.from(JSON.stringify(parsed, null, 2), 'utf-8');
    } catch {
      // Fall through to wrapped JSON
    }
  }
  const sheets = extractSheetsFromInput(input);
  const payload = {
    title: input.title,
    subtitle: input.subtitle || undefined,
    generatedBy: 'Veer AI',
    generatedAt: new Date().toISOString(),
    data:
      sheets.length > 0 && sheets[0].rows.length > 0
        ? sheets[0].rows.map((r) => {
            const obj: Record<string, unknown> = {};
            sheets[0].headers.forEach((h, i) => {
              obj[h] = r[i] ?? null;
            });
            return obj;
          })
        : raw,
  };
  return Buffer.from(JSON.stringify(payload, null, 2), 'utf-8');
}

// ---------- SVG GENERATOR ----------
function generateSvgBuffer(input: GenerateFileInput): Buffer {
  const raw = (input.content || '').trim();
  const svgMatch = raw.match(/<svg[\s\S]*<\/svg>/i);
  if (svgMatch) {
    return Buffer.from(svgMatch[0], 'utf-8');
  }
  const safeTitle = escapeHtml(input.title || 'Veer AI Graphic');
  const safeSub = escapeHtml((input.subtitle || input.summary || '').slice(0, 120));
  const fallback = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 500" width="900" height="500">
  <rect width="900" height="500" fill="#0b1220" rx="24"/>
  <rect x="0" y="0" width="900" height="8" fill="#38bdf8"/>
  <text x="60" y="130" fill="#38bdf8" font-family="sans-serif" font-size="18" font-weight="700">VEER AI</text>
  <text x="60" y="210" fill="#ffffff" font-family="sans-serif" font-size="38" font-weight="700">${safeTitle}</text>
  <text x="60" y="270" fill="#94a3b8" font-family="sans-serif" font-size="20">${safeSub}</text>
</svg>`;
  return Buffer.from(fallback, 'utf-8');
}

// ---------- STORE MANAGEMENT ----------
function pruneExpiredFiles() {
  const now = Date.now();
  for (const [id, rec] of fileStore.entries()) {
    if (now - rec.meta.createdAt > FILE_TTL_MS) {
      fileStore.delete(id);
      if (rec.diskPath) {
        fs.unlink(rec.diskPath, () => undefined);
      }
    }
  }
  while (fileStore.size > MAX_STORED_FILES) {
    const oldestKey = fileStore.keys().next().value;
    if (!oldestKey) break;
    const rec = fileStore.get(oldestKey);
    fileStore.delete(oldestKey);
    if (rec?.diskPath) {
      fs.unlink(rec.diskPath, () => undefined);
    }
  }
}

export async function generateAndStoreFile(
  input: GenerateFileInput,
): Promise<GeneratedFileArtifact> {
  const format = normalizeFileFormat(input.format);
  const title = (input.title || 'Veer AI Document').trim();
  const filename = buildFinalFilename(title, input.filename, format);
  const mimeType = MIME_BY_EXT[format] || 'text/plain; charset=utf-8';

  let buffer: Buffer;
  let textPreview: string | undefined;

  if (format === 'pdf') {
    buffer = await generatePdfBuffer(input);
  } else if (format === 'docx') {
    buffer = await generateDocxBuffer(input);
  } else if (format === 'xlsx') {
    buffer = generateXlsxBuffer(input);
  } else if (format === 'pptx') {
    buffer = await generatePptxBuffer(input);
  } else if (format === 'zip') {
    buffer = await generateZipBuffer(input);
  } else if (format === 'csv') {
    buffer = generateCsvBuffer(input);
    textPreview = buffer.toString('utf-8').replace(/^\uFEFF/, '').slice(0, 6000);
  } else if (format === 'json') {
    buffer = generateJsonBuffer(input);
    textPreview = buffer.toString('utf-8').slice(0, 6000);
  } else if (format === 'html') {
    buffer = generateHtmlBuffer(input);
    textPreview = buffer.toString('utf-8').slice(0, 6000);
  } else if (format === 'svg') {
    buffer = generateSvgBuffer(input);
    textPreview = buffer.toString('utf-8').slice(0, 6000);
  } else {
    const raw = input.content || `# ${title}\n`;
    const body =
      format === 'txt' ? stripInlineMarkdown(raw) : raw;
    buffer = Buffer.from(body, 'utf-8');
    textPreview = body.slice(0, 6000);
  }

  const id = `vf_${crypto.randomBytes(10).toString('hex')}`;
  const meta: GeneratedFileArtifact = {
    id,
    filename,
    title,
    format,
    mimeType,
    sizeBytes: buffer.length,
    downloadUrl: `/api/files/${id}/download`,
    previewUrl: `/api/files/${id}/preview`,
    previewable: PREVIEWABLE_FORMATS.has(format),
    summary: input.summary?.trim() || input.subtitle?.trim() || undefined,
    createdAt: Date.now(),
    textPreview,
  };

  let diskPath: string | undefined;
  try {
    diskPath = path.join(TMP_FILE_DIR, `${id}.${format}`);
    fs.writeFileSync(diskPath, buffer);
  } catch {
    diskPath = undefined;
  }

  pruneExpiredFiles();
  fileStore.set(id, { meta, buffer, diskPath });

  return meta;
}

export function getStoredFileById(id: string): StoredFileRecord | null {
  if (!/^vf_[a-f0-9]{20}$/.test(id)) return null;
  const rec = fileStore.get(id);
  if (!rec) return null;
  return rec;
}
