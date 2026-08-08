import { extname } from 'node:path';
import mammoth from 'mammoth';
import { PDFParse } from 'pdf-parse';

export const SUPPORTED_DOCUMENT_EXTENSIONS = ['.md', '.markdown', '.txt', '.html', '.htm', '.pdf', '.docx'] as const;

export class KnowledgeDocumentError extends Error {
  constructor(
    readonly code: 'unsupported_type' | 'empty_document' | 'document_too_large' | 'parse_failed',
    message: string,
  ) {
    super(message);
  }
}

/** Extract plain text without persisting the original upload. */
export async function extractDocumentText(
  filename: string,
  data: Buffer,
  maxChars: number,
): Promise<string> {
  const extension = extname(filename).toLowerCase();
  if (!SUPPORTED_DOCUMENT_EXTENSIONS.includes(extension as typeof SUPPORTED_DOCUMENT_EXTENSIONS[number])) {
    throw new KnowledgeDocumentError(
      'unsupported_type',
      `Unsupported document type. Use ${SUPPORTED_DOCUMENT_EXTENSIONS.join(', ')}.`,
    );
  }

  let raw: string;
  try {
    if (extension === '.pdf') {
      const parser = new PDFParse({ data: new Uint8Array(data) });
      try {
        raw = (await parser.getText()).text;
      } finally {
        await parser.destroy();
      }
    } else if (extension === '.docx') {
      raw = (await mammoth.extractRawText({ buffer: data })).value;
    } else if (extension === '.html' || extension === '.htm') {
      raw = htmlToText(data.toString('utf8'));
    } else {
      raw = data.toString('utf8');
    }
  } catch (error) {
    if (error instanceof KnowledgeDocumentError) throw error;
    throw new KnowledgeDocumentError(
      'parse_failed',
      `Could not extract text from ${filename}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const text = normalizeText(raw);
  if (!text) {
    throw new KnowledgeDocumentError(
      'empty_document',
      extension === '.pdf'
        ? 'No searchable text was found. Scanned PDFs require OCR before upload.'
        : 'No searchable text was found in the document.',
    );
  }
  if (text.length > maxChars) {
    throw new KnowledgeDocumentError(
      'document_too_large',
      `Extracted text exceeds the ${maxChars.toLocaleString()} character limit.`,
    );
  }
  return text;
}

export function normalizeText(value: string): string {
  return value
    .replace(/\0/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Lightweight HTML extraction: scripts/styles are removed before tags. */
export function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_match, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, n: string) => String.fromCodePoint(Number.parseInt(n, 16)));
}

/**
 * Paragraph-aware character chunking. Character bounds are deterministic
 * across model tokenizers; 2,000 characters is roughly 400–700 tokens.
 */
export function chunkText(text: string, maxChars: number, overlapChars: number): string[] {
  if (maxChars < 200) throw new Error('chunk size must be at least 200 characters');
  if (overlapChars < 0 || overlapChars >= maxChars) throw new Error('invalid chunk overlap');

  const normalized = normalizeText(text);
  if (!normalized) return [];

  const chunks: string[] = [];
  let start = 0;
  while (start < normalized.length) {
    let end = Math.min(start + maxChars, normalized.length);
    if (end < normalized.length) {
      const floor = start + Math.floor(maxChars * 0.55);
      const paragraph = normalized.lastIndexOf('\n\n', end);
      const sentence = Math.max(
        normalized.lastIndexOf('. ', end),
        normalized.lastIndexOf('? ', end),
        normalized.lastIndexOf('! ', end),
        normalized.lastIndexOf('。', end),
      );
      if (paragraph >= floor) end = paragraph;
      else if (sentence >= floor) end = sentence + 1;
    }

    const chunk = normalized.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    if (end >= normalized.length) break;

    const next = Math.max(start + 1, end - overlapChars);
    // Prefer starting on a word/line boundary inside the overlap window.
    const boundary = normalized.indexOf(' ', next);
    start = boundary >= 0 && boundary < end ? boundary + 1 : next;
  }
  return chunks;
}
