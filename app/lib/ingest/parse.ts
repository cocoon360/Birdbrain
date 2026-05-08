import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import matter from 'gray-matter';
import AdmZip from 'adm-zip';

export type SourceKind = 'markdown' | 'text' | 'svg' | 'html' | 'pdf' | 'docx' | 'code';

export interface ParsedChunk {
  heading: string | null;
  heading_level: number;
  body: string;
  chunk_index: number;
  word_count: number;
}

export interface ParsedDocument {
  file_path: string;       // relative to docs root
  abs_path: string;        // absolute
  title: string;
  status: string;
  category: string;
  word_count: number;
  file_mtime: number;      // unix seconds
  source_kind: SourceKind;
  source_ext: string;      // lowercased file extension including the dot, e.g. '.md'
  chunks: ParsedChunk[];
}

export interface IngestableFile {
  path: string;   // absolute path
  kind: SourceKind;
  ext: string;    // lowercased, with leading dot
}

// ── File-type classification ──────────────────────────────────────────────────
//
// Markdown / text / HTML / SVG / common source-code extensions are readable by
// default. Dependency/build folders are skipped below so a repo checkout does
// not flood the ontology with generated output. Binary formats stay deferred.

const MARKDOWN_EXT = new Set(['.md', '.markdown', '.mdown']);
const TEXT_EXT = new Set([
  '.txt',
  '.rst',
  '.org',
  '.adoc',
  '.json',
  '.yaml',
  '.yml',
  '.csv',
  '.tsv',
  '.log',
  '.ini',
  '.toml',
]);
const SVG_EXT = new Set(['.svg']);
const HTML_EXT = new Set(['.html', '.htm', '.xml']);
const PDF_EXT = new Set(['.pdf']);
const DOCX_EXT = new Set(['.docx']);

/** Can be disabled via `walkIngestableFiles(..., { includeCode: false })`. */
const CODE_EXT = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.rs',
  '.go',
  '.java',
  '.kt',
  '.kts',
  '.swift',
  '.c',
  '.h',
  '.cc',
  '.cpp',
  '.cxx',
  '.hpp',
  '.hxx',
  '.cs',
  '.rb',
  '.php',
  '.vue',
  '.svelte',
  '.sql',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.r',
  '.lua',
  '.dart',
  '.ex',
  '.exs',
  '.clj',
  '.cljs',
  '.hs',
  '.ml',
  '.elm',
  '.zig',
  '.v',
  '.gradle',
  '.groovy',
  '.scala',
  '.sc',
  '.fs',
  '.fsx',
]);

const LANG_BY_EXT: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.swift': 'swift',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hxx': 'cpp',
  '.cs': 'csharp',
  '.rb': 'ruby',
  '.php': 'php',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.sql': 'sql',
  '.sh': 'shell',
  '.bash': 'shell',
  '.zsh': 'shell',
  '.ps1': 'powershell',
  '.r': 'r',
  '.lua': 'lua',
  '.dart': 'dart',
  '.ex': 'elixir',
  '.exs': 'elixir',
  '.clj': 'clojure',
  '.cljs': 'clojure',
  '.hs': 'haskell',
  '.ml': 'ocaml',
  '.elm': 'elm',
  '.zig': 'zig',
  '.v': 'verilog',
  '.gradle': 'gradle',
  '.groovy': 'groovy',
  '.scala': 'scala',
  '.sc': 'scala',
  '.fs': 'fsharp',
  '.fsx': 'fsharp',
};

function langFromExt(ext: string): string {
  return LANG_BY_EXT[ext] ?? (ext.replace(/^\./, '') || 'text');
}

// Folders that are almost always build output, dependency caches, or VCS
// internals. We never recurse into these, regardless of the user's folder
// structure. Dot-folders are skipped separately.
const IGNORE_DIRS = new Set([
  'node_modules',
  '__pycache__',
  'venv',
  'env',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  'coverage',
  'bundle',
  'tmp',
]);

function classifyFile(
  filename: string,
  opts: { includeCode: boolean }
): { kind: SourceKind; ext: string } | null {
  const ext = path.extname(filename).toLowerCase();
  if (MARKDOWN_EXT.has(ext)) return { kind: 'markdown', ext };
  if (TEXT_EXT.has(ext)) return { kind: 'text', ext };
  if (SVG_EXT.has(ext)) return { kind: 'svg', ext };
  if (HTML_EXT.has(ext)) return { kind: 'html', ext };
  if (PDF_EXT.has(ext)) return { kind: 'pdf', ext };
  if (DOCX_EXT.has(ext)) return { kind: 'docx', ext };
  if (opts.includeCode && CODE_EXT.has(ext)) return { kind: 'code', ext };
  return null;
}

const CODE_LINES_PER_CHUNK = 160;

function chunkSourceCode(content: string): ParsedChunk[] {
  const lines = content.split('\n');
  if (!lines.length) return [];
  const chunks: ParsedChunk[] = [];
  let chunkIndex = 0;
  for (let i = 0; i < lines.length; i += CODE_LINES_PER_CHUNK) {
    const slice = lines.slice(i, i + CODE_LINES_PER_CHUNK).join('\n').trimEnd();
    if (!slice.trim()) continue;
    chunks.push({
      heading: null,
      heading_level: 0,
      body: slice,
      chunk_index: chunkIndex++,
      word_count: countWords(slice),
    });
  }
  if (!chunks.length && content.trim()) {
    chunks.push({
      heading: null,
      heading_level: 0,
      body: content.trim(),
      chunk_index: 0,
      word_count: countWords(content),
    });
  }
  return chunks;
}

// ── Status + category from path ───────────────────────────────────────────────
//
// Generic, convention-based derivation. The engine knows nothing about any
// specific project — it recognizes common folder-name tokens ("canon",
// "working", "archive", "brainstorm", "reference") and classifies accordingly.
// Category is derived from the most specific non-status folder in the path,
// stripped of numeric/underscore prefixes ("02_CHARACTER_WORK" → "character work").

const STATUS_PATTERNS: Array<{ status: string; match: RegExp }> = [
  { status: 'canon', match: /(^|\/)([0-9_]*canon)(\/|$)/i },
  { status: 'working', match: /(^|\/)([0-9_]*working)(\/|$)/i },
  { status: 'archive', match: /(^|\/)([0-9_]*archive)(\/|$)/i },
  { status: 'brainstorm', match: /(^|\/)([0-9_]*(brainstorm|scenario[-_ ]?ideas?|drafts?|experiments?))(\/|$)/i },
  { status: 'reference', match: /(^|\/)([0-9_]*reference)(\/|$)/i },
  { status: 'active', match: /(^|\/)(_?active)(\/|$)/i },
];

const STATUS_TOKENS = new Set([
  'canon',
  'working',
  'archive',
  'brainstorm',
  'reference',
  'active',
  'scenario',
  'ideas',
  'drafts',
]);

function cleanFolderName(name: string): string {
  return name.replace(/^[_\d]+/, '').replace(/[_-]+/g, ' ').trim().toLowerCase();
}

export function deriveStatus(filePath: string): string {
  const p = filePath.replace(/\\/g, '/').toLowerCase();
  for (const { status, match } of STATUS_PATTERNS) {
    if (match.test(p)) return status;
  }
  return 'general';
}

export function deriveCategory(filePath: string): string {
  const p = filePath.replace(/\\/g, '/');
  const parts = p.split('/').slice(0, -1); // drop filename
  for (let i = parts.length - 1; i >= 0; i--) {
    const clean = cleanFolderName(parts[i]);
    if (!clean) continue;
    const tokens = clean.split(/\s+/);
    if (tokens.every((t) => STATUS_TOKENS.has(t))) continue;
    return clean;
  }
  return 'general';
}

// ── Title extraction ──────────────────────────────────────────────────────────

function titleFromFilename(filePath: string): string {
  return path
    .basename(filePath, path.extname(filePath))
    .replace(/[_-]/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function extractMarkdownTitle(content: string, filePath: string): string {
  const h1 = content.match(/^#\s+(.+)$/m);
  if (h1) return h1[1].trim();
  return titleFromFilename(filePath);
}

// ── Chunking by markdown heading ──────────────────────────────────────────────

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export function chunkByHeadings(content: string): ParsedChunk[] {
  const lines = content.split('\n');
  const chunks: ParsedChunk[] = [];
  let currentHeading: string | null = null;
  let currentLevel = 0;
  let currentLines: string[] = [];
  let chunkIndex = 0;

  function flush() {
    const body = currentLines.join('\n').trim();
    if (body.length > 10) {
      chunks.push({
        heading: currentHeading,
        heading_level: currentLevel,
        body,
        chunk_index: chunkIndex++,
        word_count: countWords(body),
      });
    }
  }

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      flush();
      currentHeading = headingMatch[2].trim();
      currentLevel = headingMatch[1].length;
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }
  flush();

  return chunks;
}

// ── Plain-text chunker ────────────────────────────────────────────────────────
//
// Plain-text formats (.txt, .rst, .org, .adoc) don't have a universal heading
// convention we can rely on, so we split on blank-line runs into paragraphs
// and group them into chunks of roughly ~800 words. This keeps individual
// chunks retrieval-friendly without inventing fake headings.

function chunkPlainText(content: string): ParsedChunk[] {
  const paragraphs = content
    .split(/\n\s*\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (!paragraphs.length) return [];

  const TARGET_WORDS = 800;
  const chunks: ParsedChunk[] = [];
  let buffer: string[] = [];
  let bufferWords = 0;
  let index = 0;

  const flush = () => {
    if (!buffer.length) return;
    const body = buffer.join('\n\n');
    chunks.push({
      heading: null,
      heading_level: 0,
      body,
      chunk_index: index++,
      word_count: bufferWords,
    });
    buffer = [];
    bufferWords = 0;
  };

  for (const para of paragraphs) {
    const words = countWords(para);
    if (bufferWords && bufferWords + words > TARGET_WORDS) flush();
    buffer.push(para);
    bufferWords += words;
  }
  flush();
  return chunks;
}

// ── SVG content extractor ─────────────────────────────────────────────────────
//
// SVG is XML text. The parts that carry meaning for an ontology are: <title>
// (accessible name), <desc> (long description), and any <text> nodes (labels
// drawn on the canvas). We also surface the filename as implicit title. Uses
// a small regex/entity-decode pass instead of pulling in a full XML parser.

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
  '&nbsp;': ' ',
};

function decodeEntities(raw: string): string {
  return raw.replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39);/g, (m) => ENTITIES[m] ?? m);
}

function collectTagText(raw: string, tag: string): string[] {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi');
  const results: string[] = [];
  for (const match of raw.matchAll(re)) {
    const inner = match[1]
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const cleaned = decodeEntities(inner);
    if (cleaned) results.push(cleaned);
  }
  return results;
}

// ── HTML / XML content extractor ──────────────────────────────────────────────
//
// HTML is the noisiest structured text format most folders have. We strip it
// down to readable paragraphs so the existing chunker can handle it:
//   1. pull <title> (if any) for the document title
//   2. drop entire <script> / <style> / <noscript> / <template> blocks
//   3. drop comments
//   4. turn block-level open/close tags into newlines so paragraphs survive
//   5. strip the rest of the tags and decode entities
//
// Works fine on arbitrary XML too (steps 2–4 are no-ops for most XML).

function parseHtmlBody(raw: string, absPath: string): { title: string; body: string } {
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const explicitTitle = titleMatch
    ? decodeEntities(titleMatch[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
    : '';

  let content = raw;
  content = content.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ');
  content = content.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');
  content = content.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ');
  content = content.replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, ' ');
  content = content.replace(/<!--[\s\S]*?-->/g, ' ');

  // Block-level boundaries become paragraph breaks.
  content = content.replace(
    /<\/?(?:br|p|div|section|article|header|footer|nav|aside|main|h[1-6]|li|ul|ol|tr|td|th|table|thead|tbody|pre|blockquote|hr|dd|dt|dl|form|figure|figcaption)\b[^>]*>/gi,
    '\n'
  );

  content = content.replace(/<[^>]+>/g, ' ');
  content = decodeEntities(content);
  content = content
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const title = explicitTitle || titleFromFilename(absPath);
  return { title, body: content };
}

function buildNormalizedDocumentHtml(params: {
  title: string;
  sourceKind: 'pdf' | 'docx';
  sourceFile: string;
  body: string;
}) {
  const escapedTitle = escapeHtml(params.title);
  const escapedSource = escapeHtml(params.sourceFile);
  const escapedBody = escapeHtml(params.body || '');
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8" />',
    `<title>${escapedTitle}</title>`,
    '</head>',
    '<body>',
    `<h1>${escapedTitle}</h1>`,
    `<p><strong>Source kind:</strong> ${params.sourceKind.toUpperCase()} extraction</p>`,
    `<p><strong>Source file:</strong> ${escapedSource}</p>`,
    '<h2>Extracted text</h2>',
    `<pre>${escapedBody}</pre>`,
    '</body>',
    '</html>',
  ].join('');
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function extractPdfBody(absPath: string): { title: string; body: string } {
  const title = titleFromFilename(absPath);
  const rawBuffer = fs.readFileSync(absPath);
  const raw = rawBuffer.toString('latin1');
  const tagged = /\/StructTreeRoot\b|\/MarkInfo\s*<<[\s\S]*?\/Marked\s+true/i.test(raw);
  const streamText = extractPdfTextSnippets(raw);

  if (streamText.length === 0) {
    return {
      title,
      body: pdfUploadNoticeMarkdown(
        title,
        absPath,
        rawBuffer.byteLength,
        tagged,
        'No readable text operators were found.'
      ),
    };
  }

  return {
    title,
    body: [
      `# ${title}`,
      `Source PDF: ${path.basename(absPath)}`,
      tagged ? 'Tagged PDF: yes' : 'Tagged PDF: not detected',
      '## Extracted Text',
      streamText.join('\n\n'),
    ].join('\n\n'),
  };
}

function extractPdfTextSnippets(raw: string): string[] {
  const snippets = new Map<string, number>();
  const seenStreams = new Set<string>();

  collectPdfTextCandidates(raw).forEach((snippet) => rememberPdfSnippet(snippets, snippet));

  const streamRe = /<<(.*?)>>\s*stream\r?\n([\s\S]*?)\r?\nendstream/gi;
  for (const match of raw.matchAll(streamRe)) {
    const dict = match[1] || '';
    const payload = match[2] || '';
    const streamKey = `${dict.length}:${payload.length}:${payload.slice(0, 40)}`;
    if (seenStreams.has(streamKey)) continue;
    seenStreams.add(streamKey);

    const content = decodePdfStream(dict, payload);
    if (!content) continue;
    collectPdfTextCandidates(content).forEach((snippet) => rememberPdfSnippet(snippets, snippet));
  }

  return Array.from(snippets.keys()).slice(0, 200);
}

function decodePdfStream(dict: string, payload: string): string | null {
  const bytes = Buffer.from(payload, 'latin1');
  const filter = dict.toLowerCase();

  if (filter.includes('/flatedecode')) {
    const inflated = tryInflatePdfStream(bytes);
    return inflated ? inflated.toString('latin1') : null;
  }

  if (filter.includes('/ascii85decode') || filter.includes('/lzwdecode') || filter.includes('/runlengthdecode')) {
    return null;
  }

  return bytes.toString('latin1');
}

function tryInflatePdfStream(bytes: Buffer): Buffer | null {
  const candidates = [
    () => zlib.inflateSync(bytes),
    () => zlib.inflateRawSync(bytes),
  ];
  for (const attempt of candidates) {
    try {
      return attempt();
    } catch {
      // try next inflater
    }
  }
  return null;
}

function collectPdfTextCandidates(content: string): string[] {
  const snippets: string[] = [];
  const patterns = [
    /\((?:\\.|[^\\()])*\)\s*Tj\b/g,
    /\[(?:[^\]]|\\\])*\]\s*TJ\b/g,
    /\((?:\\.|[^\\()])*\)\s*'\b/g,
    /\((?:\\.|[^\\()])*\)\s+\((?:\\.|[^\\()])*\)\s*"\b/g,
    /<([0-9A-Fa-f\s]+)>\s*Tj\b/g,
  ];

  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      const token = match[0] || '';
      if (token.includes('[')) {
        snippets.push(...extractPdfArrayStrings(token));
      } else {
        const decoded = decodePdfToken(token);
        if (decoded) snippets.push(decoded);
      }
    }
  }

  return snippets;
}

function extractPdfArrayStrings(token: string): string[] {
  const results: string[] = [];
  const stringRe = /\((?:\\.|[^\\()])*\)|<([0-9A-Fa-f\s]+)>/g;
  for (const match of token.matchAll(stringRe)) {
    const decoded = decodePdfToken(match[0] || '');
    if (decoded) results.push(decoded);
  }
  return results;
}

function decodePdfToken(token: string): string {
  const trimmed = token.trim();
  if (trimmed.startsWith('(')) return decodePdfLiteralString(trimmed);
  if (trimmed.startsWith('<')) return decodePdfHexString(trimmed);
  return '';
}

function decodePdfLiteralString(token: string): string {
  let result = '';
  let depth = 0;
  let started = false;

  for (let i = 0; i < token.length; i++) {
    const char = token[i];
    if (!started) {
      if (char === '(') {
        started = true;
        depth = 1;
      }
      continue;
    }

    if (char === '\\') {
      const next = token[i + 1] || '';
      if (/[0-7]/.test(next)) {
        const octal = token.slice(i + 1).match(/^[0-7]{1,3}/)?.[0] || '';
        if (octal) {
          result += String.fromCharCode(parseInt(octal, 8));
          i += octal.length;
          continue;
        }
      }

      const escapes: Record<string, string> = {
        n: '\n',
        r: '\r',
        t: '\t',
        b: '\b',
        f: '\f',
        '(': '(',
        ')': ')',
        '\\': '\\',
      };
      if (next === '\n' || next === '\r') {
        i += next === '\r' && token[i + 2] === '\n' ? 2 : 1;
        continue;
      }
      result += escapes[next] ?? next;
      i += 1;
      continue;
    }

    if (char === '(') {
      depth += 1;
      result += char;
      continue;
    }
    if (char === ')') {
      depth -= 1;
      if (depth === 0) break;
      result += char;
      continue;
    }

    result += char;
  }

  return normalizePdfExtractedText(result);
}

function decodePdfHexString(token: string): string {
  const hex = token.replace(/[<>\s]/g, '');
  if (!hex) return '';
  const evenHex = hex.length % 2 === 0 ? hex : `${hex}0`;
  const bytes = Buffer.from(evenHex, 'hex');

  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let decoded = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      decoded += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return normalizePdfExtractedText(decoded);
  }

  return normalizePdfExtractedText(bytes.toString('latin1'));
}

function normalizePdfExtractedText(value: string): string {
  return value
    .replace(/\0/g, '')
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function rememberPdfSnippet(store: Map<string, number>, snippet: string) {
  const normalized = normalizePdfExtractedText(snippet);
  if (normalized.length < 3) return;
  if (!/[A-Za-z0-9]{2}/.test(normalized)) return;
  if (store.has(normalized)) {
    store.set(normalized, (store.get(normalized) || 0) + 1);
    return;
  }
  store.set(normalized, 1);
}

function pdfUploadNoticeMarkdown(title: string, absPath: string, sizeBytes: number, tagged: boolean, reason?: string) {
  return [
    `# ${title}`,
    `Source PDF: ${path.basename(absPath)}`,
    '## PDF Included',
    tagged
      ? 'Bird Brain detected a tagged/text PDF, but the lightweight extractor could not recover enough readable text.'
      : 'Bird Brain kept this PDF in the uploaded corpus, but it does not look like a simple tagged/text PDF.',
    'Use the accompanying Markdown/HTML export when available for reliable concept generation.',
    reason ? `Reason: ${reason}` : '',
    `File size: ${Math.max(1, Math.round(sizeBytes / 1024))} KB`,
  ].filter(Boolean).join('\n\n');
}

function extractDocxBody(absPath: string): { title: string; body: string } {
  const title = titleFromFilename(absPath);
  try {
    const zip = new AdmZip(absPath);
    const entry = zip.getEntry('word/document.xml');
    if (!entry) {
      return {
        title,
        body: [
          `Source DOCX: ${path.basename(absPath)}`,
          'DOCX extraction notice: missing word/document.xml in archive.',
          'Export this file as HTML for the most reliable ingest.',
        ].join('\n\n'),
      };
    }
    const xml = entry.getData().toString('utf-8');
    const text = extractDocxText(xml);
    return {
      title,
      body:
        text ||
        [
          `Source DOCX: ${path.basename(absPath)}`,
          'DOCX extraction notice: no readable text found in document XML.',
          'Export this file as HTML for the most reliable ingest.',
        ].join('\n\n'),
    };
  } catch {
    return {
      title,
      body: [
        `Source DOCX: ${path.basename(absPath)}`,
        'DOCX extraction notice: could not parse this file.',
        'Export this file as HTML for the most reliable ingest.',
      ].join('\n\n'),
    };
  }
}

function extractDocxText(xml: string) {
  let text = xml;
  text = text.replace(/<\/w:p>/g, '\n\n');
  text = text.replace(/<\/w:tr>/g, '\n');
  text = text.replace(/<w:tab\/>/g, '\t');
  text = text.replace(/<w:br\/>/g, '\n');
  text = text.replace(/<[^>]+>/g, ' ');
  text = decodeEntities(text);
  text = text
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text;
}

function extractSvgBody(raw: string, absPath: string): { title: string; body: string } {
  const titles = collectTagText(raw, 'title');
  const descs = collectTagText(raw, 'desc');
  const texts = collectTagText(raw, 'text');

  const displayTitle = titles[0] || titleFromFilename(absPath);
  const sections: string[] = [];
  sections.push(`SVG asset: ${path.basename(absPath)}`);
  if (titles.length) sections.push(`Title(s): ${titles.join(' · ')}`);
  if (descs.length) sections.push(`Description:\n${descs.join('\n')}`);
  if (texts.length) sections.push(`On-canvas text:\n${texts.join('\n')}`);
  if (sections.length === 1) {
    // No metadata in the SVG. We still keep a stub so the filename is
    // searchable; but the chunk will be short and filtered out by chunk-length
    // heuristics downstream unless we give it something.
    sections.push('(no embedded title, description, or text labels found)');
  }
  return { title: displayTitle, body: sections.join('\n\n') };
}

// ── Unified parser ────────────────────────────────────────────────────────────

export async function parseIngestableFile(file: IngestableFile, docsRoot: string): Promise<ParsedDocument> {
  const stat = fs.statSync(file.path);
  const relativePath = path.relative(docsRoot, file.path);
  const status = deriveStatus(relativePath);
  const category = deriveCategory(relativePath);
  const file_mtime = Math.floor(stat.mtimeMs / 1000);

  let title: string;
  let chunks: ParsedChunk[];
  let word_count: number;

  if (file.kind === 'markdown') {
    const raw = fs.readFileSync(file.path, 'utf-8');
    const { content } = matter(raw);
    title = extractMarkdownTitle(content, file.path);
    chunks = chunkByHeadings(content);
    word_count = countWords(content);
  } else if (file.kind === 'text') {
    const raw = fs.readFileSync(file.path, 'utf-8');
    // First non-empty line is a reasonable title guess, but fall back to the
    // filename if it's too short, too long, or mostly punctuation (which is
    // common for .json / .csv / .yaml where the first line is "{" or a header
    // row).
    const firstLine = raw.split('\n').find((l) => l.trim().length > 0)?.trim();
    const alphaNumCount = firstLine ? (firstLine.match(/[A-Za-z0-9]/g)?.length ?? 0) : 0;
    title =
      firstLine && firstLine.length < 120 && alphaNumCount >= 4
        ? firstLine.replace(/^#+\s*/, '')
        : titleFromFilename(file.path);
    chunks = chunkPlainText(raw);
    word_count = countWords(raw);
  } else if (file.kind === 'svg') {
    const raw = fs.readFileSync(file.path, 'utf-8');
    const { title: svgTitle, body } = extractSvgBody(raw, file.path);
    title = svgTitle;
    chunks = [
      {
        heading: null,
        heading_level: 0,
        body,
        chunk_index: 0,
        word_count: countWords(body),
      },
    ];
    word_count = chunks[0].word_count;
  } else if (file.kind === 'html') {
    const raw = fs.readFileSync(file.path, 'utf-8');
    const { title: htmlTitle, body } = parseHtmlBody(raw, file.path);
    title = htmlTitle;
    chunks = body ? chunkPlainText(body) : [];
    word_count = countWords(body);
    if (!chunks.length && word_count > 0) {
      // Short HTML page with no paragraph breaks — keep it as a single chunk
      // instead of dropping the whole document.
      chunks = [
        {
          heading: null,
          heading_level: 0,
          body,
          chunk_index: 0,
          word_count,
        },
      ];
    }
  } else if (file.kind === 'pdf') {
    const { title: pdfTitle, body } = extractPdfBody(file.path);
    const normalizedHtml = buildNormalizedDocumentHtml({
      title: pdfTitle,
      sourceKind: 'pdf',
      sourceFile: path.basename(file.path),
      body,
    });
    const { title: htmlTitle, body: htmlBody } = parseHtmlBody(normalizedHtml, file.path);
    title = htmlTitle;
    chunks = htmlBody ? chunkPlainText(htmlBody) : [];
    word_count = countWords(htmlBody);
    if (!chunks.length && word_count > 0) {
      chunks = [
        {
          heading: null,
          heading_level: 0,
          body: htmlBody,
          chunk_index: 0,
          word_count,
        },
      ];
    }
  } else if (file.kind === 'docx') {
    const { title: docxTitle, body } = extractDocxBody(file.path);
    const normalizedHtml = buildNormalizedDocumentHtml({
      title: docxTitle,
      sourceKind: 'docx',
      sourceFile: path.basename(file.path),
      body,
    });
    const { title: htmlTitle, body: htmlBody } = parseHtmlBody(normalizedHtml, file.path);
    title = htmlTitle;
    chunks = htmlBody ? chunkPlainText(htmlBody) : [];
    word_count = countWords(htmlBody);
    if (!chunks.length && word_count > 0) {
      chunks = [
        {
          heading: null,
          heading_level: 0,
          body: htmlBody,
          chunk_index: 0,
          word_count,
        },
      ];
    }
  } else {
    // code
    const raw = fs.readFileSync(file.path, 'utf-8');
    const lang = langFromExt(file.ext);
    title = titleFromFilename(file.path);
    const header = `Source file: ${path.basename(file.path)} (language: ${lang})\n\n`;
    let bodyChunks = chunkSourceCode(raw);
    if (!bodyChunks.length) {
      bodyChunks = [
        {
          heading: null,
          heading_level: 0,
          body: '(empty source file)',
          chunk_index: 0,
          word_count: 2,
        },
      ];
    }
    chunks = bodyChunks.map((c, i) => ({
      ...c,
      chunk_index: i,
      body: i === 0 ? `${header}${c.body}` : c.body,
      word_count: countWords(i === 0 ? `${header}${c.body}` : c.body),
    }));
    word_count = countWords(raw);
  }

  return {
    file_path: relativePath,
    abs_path: file.path,
    title,
    status,
    category,
    word_count,
    file_mtime,
    source_kind: file.kind,
    source_ext: file.ext,
    chunks,
  };
}

// Backward-compatible wrapper for the one legacy caller that still uses the
// markdown-only shape.
export function parseMarkdownFile(absPath: string, docsRoot: string): Promise<ParsedDocument> {
  return parseIngestableFile(
    { path: absPath, kind: 'markdown', ext: path.extname(absPath).toLowerCase() },
    docsRoot
  );
}

// ── Directory walker ──────────────────────────────────────────────────────────

export interface WalkIngestableOptions {
  /** When false, skip common source-code extensions (see CODE_EXT). */
  includeCode?: boolean;
}

export function walkIngestableFiles(dir: string, options: WalkIngestableOptions = {}): IngestableFile[] {
  const includeCode = options.includeCode !== false;
  const results: IngestableFile[] = [];
  function walk(current: string) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        if (IGNORE_DIRS.has(entry.name)) continue;
        walk(full);
      } else if (entry.isFile()) {
        const classified = classifyFile(entry.name, { includeCode });
        if (classified) {
          results.push({ path: full, kind: classified.kind, ext: classified.ext });
        }
      }
    }
  }
  walk(dir);
  return results;
}

// Kept as a legacy alias for places that still expect only markdown paths.
export function walkMarkdownFiles(dir: string): string[] {
  return walkIngestableFiles(dir)
    .filter((f) => f.kind === 'markdown')
    .map((f) => f.path);
}
