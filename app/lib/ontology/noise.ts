// Generic bucket terms that should never surface as top-level concepts.
// These usually come from folder names or upload plumbing, not real ontology.
export const GENERIC_ONTOLOGY_NOISE_SLUGS = new Set([
  'general',
  'assets',
  'asset',
  'docs',
  'doc',
  'documents',
  'document',
  'files',
  'file',
  'folder',
  'folders',
  'uploads',
  'upload',
  'misc',
  'other',
  'unknown',
]);
