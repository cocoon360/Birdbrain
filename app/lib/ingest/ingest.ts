import path from 'path';
import { getDb } from '../db/database';
import { deriveConcepts } from './derive-concepts';
import {
  parseIngestableFile,
  walkIngestableFiles,
  type IngestableFile,
  type ParsedDocument,
  type SourceKind,
} from './parse';
import { loadProjectGuidance, splitGuidanceFiles } from './project-guidance';

function deriveProjectName(docsRoot: string): string {
  const base = path.basename(path.resolve(docsRoot));
  // Clean numeric/underscore prefixes and normalize casing.
  return base
    .replace(/^[_\d]+/, '')
    .replace(/[_-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ') || base;
}

interface IngestStats {
  added: number;
  updated: number;
  removed: number;
  total: number;
  entities_seeded: number;
  mentions_recorded: number;
  by_kind: Record<SourceKind, number>;
}

const ZERO_BY_KIND: Record<SourceKind, number> = {
  markdown: 0,
  text: 0,
  svg: 0,
  html: 0,
  pdf: 0,
  docx: 0,
  code: 0,
};

export interface RunIngestionOptions {
  userGuidance?: string;
  /** When set, overrides `project_meta.ingest_include_code` for this run and persists the choice. */
  includeCode?: boolean;
}

function parseBoolMeta(v: string | undefined): boolean {
  if (!v) return true;
  const s = v.trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes';
}

export async function runIngestion(
  docsRoot: string,
  options: RunIngestionOptions = {}
): Promise<IngestStats> {
  const db = getDb();
  const now = Math.floor(Date.now() / 1000);
  const stats: IngestStats = {
    added: 0,
    updated: 0,
    removed: 0,
    total: 0,
    entities_seeded: 0,
    mentions_recorded: 0,
    by_kind: { ...ZERO_BY_KIND },
  };

  const storedInclude = db
    .prepare(`SELECT value FROM project_meta WHERE key = 'ingest_include_code'`)
    .get() as { value: string } | undefined;
  const includeCode =
    options.includeCode !== undefined
      ? Boolean(options.includeCode)
      : parseBoolMeta(storedInclude?.value);

  db.prepare(
    `INSERT INTO project_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run('ingest_include_code', includeCode ? 'true' : 'false');

  const files = walkIngestableFiles(docsRoot, { includeCode });
  // Guidance files are always markdown/text by nature; we pass absolute paths
  // through so splitGuidanceFiles can inspect filenames. We only split against
  // the markdown + text set because SVGs are never guidance files.
  const markdownAndTextPaths = files
    .filter((f) => f.kind === 'markdown' || f.kind === 'text')
    .map((f) => f.path);
  const { guidance: guidanceFiles } = splitGuidanceFiles(markdownAndTextPaths, docsRoot);
  const guidanceSet = new Set(guidanceFiles);
  const contentFiles: IngestableFile[] = files.filter((f) => !guidanceSet.has(f.path));
  const guidance = loadProjectGuidance(guidanceFiles, docsRoot);

  stats.total = contentFiles.length;
  for (const file of contentFiles) stats.by_kind[file.kind] += 1;

  const kindSummary = (Object.entries(stats.by_kind) as Array<[SourceKind, number]>)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} ${k}`)
    .join(' · ');
  console.log(
    `Found ${contentFiles.length} ingestable files in ${docsRoot}` +
      (kindSummary ? ` (${kindSummary})` : '') +
      ` · include_code=${includeCode}`
  );
  if (guidance.source_files.length) {
    console.log(`Loaded ${guidance.source_files.length} guidance file(s): ${guidance.source_files.join(', ')}`);
  }

  // ── Pass 1: Parse every document into memory ───────────────────────────────
  const parsed: ParsedDocument[] = [];
  for (const file of contentFiles) {
    try {
      parsed.push(await parseIngestableFile(file, docsRoot));
    } catch (err) {
      console.error(`Error parsing ${file.path}:`, err);
    }
  }

  // ── Prepared statements ────────────────────────────────────────────────────
  const existingPaths = new Set<string>(
    (db.prepare('SELECT path FROM documents').all() as { path: string }[]).map((r) => r.path)
  );

  const upsertDoc = db.prepare(`
    INSERT INTO documents (
      path, title, status, category, word_count, file_mtime, ingested_at,
      source_kind, source_ext
    )
    VALUES (
      @path, @title, @status, @category, @word_count, @file_mtime, @ingested_at,
      @source_kind, @source_ext
    )
    ON CONFLICT(path) DO UPDATE SET
      title = excluded.title,
      status = excluded.status,
      category = excluded.category,
      word_count = excluded.word_count,
      file_mtime = excluded.file_mtime,
      ingested_at = excluded.ingested_at,
      source_kind = excluded.source_kind,
      source_ext = excluded.source_ext
  `);

  const getDocId = db.prepare('SELECT id FROM documents WHERE path = ?');
  const deleteChunks = db.prepare('DELETE FROM chunks WHERE document_id = ?');
  const insertChunk = db.prepare(`
    INSERT INTO chunks (document_id, heading, heading_level, body, chunk_index, word_count)
    VALUES (@document_id, @heading, @heading_level, @body, @chunk_index, @word_count)
  `);
  const chunkIdsByPath = new Map<string, { documentId: number; chunkIdsByIndex: number[] }>();

  // ── Pass 2: Insert documents and chunks only ───────────────────────────────
  const seenPaths = new Set<string>();

  const ingestFile = db.transaction((doc: ParsedDocument) => {
    seenPaths.add(doc.file_path);
    const isNew = !existingPaths.has(doc.file_path);

    upsertDoc.run({
      path: doc.file_path,
      title: doc.title,
      status: doc.status,
      category: doc.category,
      word_count: doc.word_count,
      file_mtime: doc.file_mtime,
      ingested_at: now,
      source_kind: doc.source_kind,
      source_ext: doc.source_ext,
    });

    const docRow = getDocId.get(doc.file_path) as { id: number } | undefined;
    if (!docRow) return;
    const docId = docRow.id;

    deleteChunks.run(docId);
    const chunkIdsByIndex: number[] = [];

    for (const chunk of doc.chunks) {
      const result = insertChunk.run({
        document_id: docId,
        heading: chunk.heading ?? null,
        heading_level: chunk.heading_level,
        body: chunk.body,
        chunk_index: chunk.chunk_index,
        word_count: chunk.word_count,
      });
      chunkIdsByIndex[chunk.chunk_index] = Number(result.lastInsertRowid);
    }
    chunkIdsByPath.set(doc.file_path, { documentId: docId, chunkIdsByIndex });

    if (isNew) stats.added++;
    else stats.updated++;
  });

  for (const doc of parsed) {
    try {
      ingestFile(doc);
    } catch (err) {
      console.error(`Error ingesting ${doc.file_path}:`, err);
    }
  }

  // Remove documents whose files no longer exist
  const allDocs = db.prepare('SELECT id, path FROM documents').all() as { id: number; path: string }[];
  const removeSmt = db.prepare('DELETE FROM documents WHERE id = ?');
  for (const doc of allDocs) {
    if (!seenPaths.has(doc.path)) {
      removeSmt.run(doc.id);
      stats.removed++;
    }
  }

  db.prepare(`
    INSERT INTO ingestion_runs (ran_at, docs_added, docs_updated, docs_removed)
    VALUES (?, ?, ?, ?)
  `).run(now, stats.added, stats.updated, stats.removed);

  // Record project metadata derived from the folder we were pointed at. This
  // is how the UI stays project-agnostic: there is no hardcoded project name.
  const projectName = deriveProjectName(docsRoot);
  db.prepare(`
    INSERT INTO project_meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run('project_name', projectName);
  db.prepare(`
    INSERT INTO project_meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run('docs_root', docsRoot);
  db.prepare(`
    INSERT INTO project_meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run('guidance_files', JSON.stringify(guidance.source_files));
  db.prepare(`
    INSERT INTO project_meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run('guidance_priority_terms', JSON.stringify(guidance.prioritize_terms));
  db.prepare(`
    INSERT INTO project_meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run('guidance_ignore_terms', JSON.stringify(guidance.ignore_terms));
  const mergedGuidanceNotes = [options.userGuidance?.trim(), guidance.notes?.trim()]
    .filter((piece): piece is string => Boolean(piece && piece.length))
    .join('\n\n');
  db.prepare(`
    INSERT INTO project_meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run('guidance_notes', mergedGuidanceNotes);
  db.prepare(`
    INSERT INTO project_meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run('corpus_signature', buildCorpusSignature(parsed));

  // Seed deterministic concepts from the freshly parsed corpus so concept
  // surfaces still work before AI ontology generation completes.
  const seededConcepts = deriveConcepts(parsed, guidance);
  replaceSeededConcepts({
    db,
    parsed,
    seededConcepts,
    chunkIdsByPath,
  });
  stats.entities_seeded = seededConcepts.length;
  stats.mentions_recorded = countSeededMentionRows(db);

  return stats;
}

function buildCorpusSignature(parsed: ParsedDocument[]): string {
  const total = parsed.length;
  const maxMtime = parsed.reduce((max, doc) => Math.max(max, doc.file_mtime), 0);
  const totalWords = parsed.reduce((sum, doc) => sum + doc.word_count, 0);
  return `${total}:${maxMtime}:${totalWords}`;
}

function replaceSeededConcepts(input: {
  db: ReturnType<typeof getDb>;
  parsed: ParsedDocument[];
  seededConcepts: ReturnType<typeof deriveConcepts>;
  chunkIdsByPath: Map<string, { documentId: number; chunkIdsByIndex: number[] }>;
}) {
  const { db, parsed, seededConcepts, chunkIdsByPath } = input;
  const existingSeeded = db
    .prepare(`SELECT id FROM entities WHERE source = 'seeded'`)
    .all() as Array<{ id: number }>;
  if (existingSeeded.length > 0) {
    db.prepare(
      `DELETE FROM entity_mentions WHERE entity_id IN (${existingSeeded.map(() => '?').join(',')})`
    ).run(...existingSeeded.map((row) => row.id));
  }
  db.prepare(`DELETE FROM entities WHERE source = 'seeded'`).run();

  const insertEntity = db.prepare(
    `INSERT INTO entities (slug, name, type, aliases_json, summary, source, created_at)
     VALUES (?, ?, ?, ?, ?, 'seeded', ?)`
  );
  const insertMention = db.prepare(
    `INSERT INTO entity_mentions (entity_id, document_id, chunk_id, match_count)
     VALUES (?, ?, ?, ?)`
  );
  const now = Math.floor(Date.now() / 1000);

  for (const concept of seededConcepts) {
    const summary = buildSeededConceptSummary(concept.name, concept.type, concept.evidence.body_doc_hits);
    const entityResult = insertEntity.run(
      concept.slug,
      concept.name,
      concept.type,
      JSON.stringify(concept.aliases),
      summary,
      now
    );
    const entityId = Number(entityResult.lastInsertRowid);
    for (const doc of parsed) {
      const docRef = chunkIdsByPath.get(doc.file_path);
      if (!docRef) continue;
      for (const chunk of doc.chunks) {
        const chunkId = docRef.chunkIdsByIndex[chunk.chunk_index];
        if (!chunkId) continue;
        const matchCount = countAliasMatches([chunk.heading ?? '', chunk.body].join('\n'), concept.aliases);
        if (matchCount > 0) {
          insertMention.run(entityId, docRef.documentId, chunkId, matchCount);
        }
      }
    }
  }
}

function buildSeededConceptSummary(name: string, type: string, documentCount?: number) {
  const kind = type && type !== 'concept' ? type : 'concept';
  if (documentCount && documentCount > 1) {
    return `${name} is a recurring ${kind} across ${documentCount} documents in this workspace.`;
  }
  return `${name} is a recurring ${kind} in this workspace.`;
}

function countAliasMatches(text: string, aliases: string[]) {
  return aliases.reduce((sum, alias) => {
    if (!alias || alias.length < 2) return sum;
    const matches = text.match(new RegExp(`\\b${escapeRegExp(alias)}\\b`, 'gi'));
    return sum + (matches?.length ?? 0);
  }, 0);
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countSeededMentionRows(db: ReturnType<typeof getDb>) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM entity_mentions em
       JOIN entities e ON e.id = em.entity_id
       WHERE e.source = 'seeded'`
    )
    .get() as { n: number };
  return row.n;
}
