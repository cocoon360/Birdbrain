import fs from 'fs';
import path from 'path';
import { getProjectMeta } from '../db/queries';
import { resolveWorkspaceEngineConfig } from '../engine';
import { resolveSecret } from '../engine/secrets';

const DEFAULT_MODEL = 'gpt-5.5';
const RESPONSES_ENDPOINT = 'https://api.openai.com/v1/responses';

interface OpenAIResponsesBody {
  output_text?: string;
  output?: Array<{
    content?: Array<{
      type?: string;
      text?: string;
    }>;
  }>;
  error?: {
    message?: string;
  };
}

export async function extractPdfWithOpenAI(absPath: string): Promise<{ title: string; body: string }> {
  const title = titleFromFilename(absPath);
  const engineConfig = resolveWorkspaceEngineConfig(getProjectMeta());
  const keyEnv = engineConfig.apiKeyEnvVar || 'OPENAI_API_KEY';
  const key = await resolveSecret(keyEnv);
  if (!key) {
    throw new Error(`PDF OCR fork requires an OpenAI key. Set ${keyEnv} or configure the hosted GPT engine.`);
  }

  const model = hostedOpenAIModel(engineConfig.model);
  const pdfBytes = fs.readFileSync(absPath);
  console.log(`[pdf-ocr-fork] GPT OCR starting for ${path.basename(absPath)} (${Math.round(pdfBytes.byteLength / 1024)} KB) using ${model}`);
  const fileData = `data:application/pdf;base64,${pdfBytes.toString('base64')}`;
  const res = await fetch(RESPONSES_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model,
      input: [
        {
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: [
                'You are OCR-ing a PDF for Bird Brain ingestion.',
                'Extract the document text as literally as possible.',
                'Preserve headings, section breaks, lists, page labels, and table rows when readable.',
                'Do not summarize, analyze, or add commentary.',
                'If text is ambiguous, keep your best literal transcription.',
                'Return only the extracted text.',
              ].join('\n'),
            },
            {
              type: 'input_file',
              filename: path.basename(absPath),
              file_data: fileData,
            },
          ],
        },
      ],
    }),
  });

  const text = await res.text();
  let json: OpenAIResponsesBody | null = null;
  try {
    json = JSON.parse(text) as OpenAIResponsesBody;
  } catch {
    // handled below
  }

  if (!res.ok) {
    const message = json?.error?.message || `HTTP ${res.status}`;
    throw new Error(`OpenAI PDF OCR failed for ${path.basename(absPath)}: ${message}`);
  }

  const extracted = collectOutputText(json).trim();
  if (!extracted) {
    throw new Error(`OpenAI PDF OCR returned no readable text for ${path.basename(absPath)}.`);
  }
  console.log(`[pdf-ocr-fork] GPT OCR completed for ${path.basename(absPath)} (${extracted.length} chars)`);

  return {
    title,
    body: [
      `# ${title}`,
      `Source PDF: ${path.basename(absPath)}`,
      `PDF extraction mode: GPT OCR fork`,
      '',
      extracted,
    ].join('\n'),
  };
}

function collectOutputText(body: OpenAIResponsesBody | null) {
  if (!body) return '';
  if (typeof body.output_text === 'string') return body.output_text;
  return (body.output ?? [])
    .flatMap((item) => item.content ?? [])
    .map((part) => (part.type === 'output_text' || part.type === 'text' ? part.text ?? '' : ''))
    .filter(Boolean)
    .join('\n');
}

function hostedOpenAIModel(configuredModel?: string | null) {
  const configured = (
    configuredModel ||
    process.env.BIRDBRAIN_HOSTED_ENGINE_MODEL ||
    process.env.OPENAI_MODEL ||
    ''
  ).trim();
  if (/^gpt-[\w.-]+$/i.test(configured)) return configured;
  return DEFAULT_MODEL;
}

function titleFromFilename(filePath: string): string {
  return path
    .basename(filePath, path.extname(filePath))
    .replace(/[_-]/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}
