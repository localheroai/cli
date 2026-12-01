import path from 'path';
import { flattenTranslations, parseFile } from './files.js';
import {
  TranslationFile,
  ProjectConfig,
} from '../types/index.js';
import { TranslationBatch } from './translation-processor.js';
import { findMissingPoTranslations, createUniqueKey, PLURAL_PREFIX, PLURAL_SUFFIX_REGEX } from './po-utils.js';
import { filterKeys, RemovedKey } from './ignore-keys.js';
import { documentTargetPath, isDocumentPath } from './documents.js';
import { readSourceYamlComments, type KeyComments } from './yaml-comments.js';

const POT_EXTENSION = '.pot';

export function isDjangoWorkflow(config: ProjectConfig): boolean {
  return config.translationFiles?.workflow === 'django';
}

export function getDjangoSourcePath(targetPath: string): string {
  return targetPath.replace(
    /\/LC_MESSAGES\/([^/]+)\.po$/,
    '/LC_MESSAGES/sources/$1-generated.po'
  );
}

export interface MissingLocaleEntry {
  path: string;
  locale: string;
  targetPath: string;
  keys: Record<string, SourceKeyDetails>;
  keyCount?: number;
}

export interface BatchResult {
  batches: TranslationBatch[];
  errors: BatchError[];
}

interface BatchError {
  type: string;
  message: string;
  path: string;
}

interface TranslationKeysResult {
  missingKeys: Record<string, SourceKeyDetails>;
  skippedKeys: Record<string, SkippedKeyDetails>;
}

export type TranslationPrimitiveValue = string | boolean | number | string[];

export interface TranslationWithMetadata {
  value: TranslationPrimitiveValue;
  context?: string;
  metadata?: {
    po_plural?: boolean;
    plural_index?: number;
    msgid_plural?: string;
    msgid?: string;
    translator_comments?: string;
    [key: string]: unknown;
  };
  sourceKey?: string;
}

export type TranslationValue = TranslationPrimitiveValue | TranslationWithMetadata;

interface SourceKeyDetails {
  value: TranslationPrimitiveValue;
  sourceKey?: string;
  context?: string;
  metadata?: {
    po_plural?: boolean;
    plural_index?: number;
    msgid_plural?: string;
    msgid?: string;
    translator_comments?: string;
    source_references?: string[];
    [key: string]: unknown;
  };
}

interface SkippedKeyDetails {
  reason: string;
  value?: TranslationPrimitiveValue;
}

/**
 * Extract primitive value from any value type
 */
function extractPrimitiveValue(value: unknown): TranslationPrimitiveValue {
  if (Array.isArray(value) || typeof value === 'boolean' || typeof value === 'string' || typeof value === 'number') {
    return value;
  }

  if (typeof value === 'object' && value !== null) {
    console.warn('Unexpected object format in translation value, stringifying:', value);
    return JSON.stringify(value);
  }

  return String(value);
}

/**
 * Find keys in source that are missing from target
 * @param sourceKeys The source translation keys
 * @param targetKeys The target translation keys
 * @returns Object containing missing and skipped keys
 */
const CLDR_CATEGORIES = ['zero', 'one', 'two', 'few', 'many', 'other'];

export function splitPluralKey(key: string): { base: string; category: string } | null {
  const lastDot = key.lastIndexOf('.');
  if (lastDot === -1) return null;
  const category = key.slice(lastDot + 1);
  if (!CLDR_CATEGORIES.includes(category)) return null;
  return { base: key.slice(0, lastDot), category };
}

// A key is a real plural form only if its base has a sibling CLDR category in
// the source — a lone `errors.other` with no `errors.one` is NOT a plural.
function isPluralForm(key: string, sourceKeys: Record<string, any>): boolean {
  const parsed = splitPluralKey(key);
  if (!parsed) return false;
  return CLDR_CATEGORIES.some(
    (cat) => cat !== parsed.category && `${parsed.base}.${cat}` in sourceKeys
  );
}

// Bases whose direct children in the source are all CLDR categories, at least
// two of them, and nothing nested: the rule the backend importer uses to stamp a
// Rails plural group (CldrPlurals.plural_group?).
function yamlPluralGroupBases(sourceKeys: Record<string, any>): Set<string> {
  const categoriesByBase = new Map<string, string[]>();
  const disqualified = new Set<string>();

  for (const key of Object.keys(sourceKeys)) {
    const parts = key.split('.');
    for (let depth = 1; depth < parts.length - 1; depth++) {
      disqualified.add(parts.slice(0, depth).join('.'));
    }
    if (parts.length < 2) continue;

    const base = parts.slice(0, -1).join('.');
    const child = parts[parts.length - 1];
    if (!CLDR_CATEGORIES.includes(child)) {
      disqualified.add(base);
      continue;
    }
    categoriesByBase.set(base, [...(categoriesByBase.get(base) ?? []), child]);
  }

  const bases = new Set<string>();
  for (const [base, categories] of categoriesByBase) {
    if (!disqualified.has(base) && categories.length >= 2) bases.add(base);
  }
  return bases;
}

// The same rule over a bare key set, for callers (--changed-only filtering)
// that hold changed key names rather than a source map.
export function yamlPluralGroupBasesFromKeys(keys: Iterable<string>): Set<string> {
  return yamlPluralGroupBases(Object.fromEntries([...keys].map((key) => [key, true])));
}

// The same rule read from the parsed YAML tree, which unlike flattened keys
// can tell a nested `foo: { one:, other: }` from literal `"foo.one"` keys.
export function yamlPluralGroupBasesFromTree(node: unknown, prefix = ''): Set<string> {
  const bases = new Set<string>();
  if (!node || typeof node !== 'object' || Array.isArray(node)) return bases;

  const entries = Object.entries(node as Record<string, unknown>);
  const isGroup = prefix !== '' && entries.length >= 2 && entries.every(
    ([key, value]) => CLDR_CATEGORIES.includes(key) && (value === null || typeof value !== 'object')
  );
  if (isGroup) {
    bases.add(prefix);
    return bases;
  }

  for (const [key, value] of entries) {
    for (const base of yamlPluralGroupBasesFromTree(value, prefix ? `${prefix}.${key}` : key)) {
      bases.add(base);
    }
  }
  return bases;
}

function yamlPluralMetadata(base: string, category: string) {
  return { plural: true, plural_format: 'yaml', plural_category: category, plural_base: base };
}

export function findMissingTranslations(
  sourceKeys: Record<string, any>,
  targetKeys: Record<string, any>,
  localeCategories?: string[],
  sourcePluralBases?: Set<string>
): TranslationKeysResult {
  const missingKeys: Record<string, SourceKeyDetails> = {};
  const skippedKeys: Record<string, SkippedKeyDetails> = {};
  const hasValue = (entry: any): boolean => {
    if (entry === undefined || entry === null) return false;
    if (Array.isArray(entry)) return true;
    if (typeof entry === 'object') return 'value' in entry ? hasValue(entry.value) : true;
    return Boolean(entry);
  };

  // Presence check for non-string config scalars (numbers/booleans): a numeric `0`
  // or boolean `false` counts as present, but `''`, null/undefined, and a blank
  // metadata wrapper do not.
  const hasConfigValue = (entry: any): boolean => {
    if (entry === undefined || entry === null) return false;
    if (typeof entry === 'object') return 'value' in entry ? hasConfigValue(entry.value) : false;
    if (typeof entry === 'string') return entry.trim() !== '';
    return true;
  };

  // Only an exactly-`["other"]` locale collapses a plural to a flat key.
  const collapsesToFlat = !!localeCategories &&
    localeCategories.length === 1 && localeCategories[0] === 'other';

  const isSatisfied = (key: string): boolean => {
    if (hasValue(targetKeys[key])) return true;
    if (!collapsesToFlat) return false;

    // A flat target value satisfies the `.other` form ONLY for a real plural
    // group (sibling category in source) — a lone `errors.other` is not a plural
    // and must not be silently satisfied by a flat `errors` value.
    const parsed = splitPluralKey(key);
    if (!parsed || parsed.category !== 'other' || !isPluralForm(key, sourceKeys)) return false;
    return hasValue(targetKeys[parsed.base]);
  };

  const isNeeded = (key: string): boolean => {
    if (!localeCategories) return true;
    const parsed = splitPluralKey(key);
    if (!parsed || !isPluralForm(key, sourceKeys)) return true;

    // A plural form is needed only when the locale's categories include it. The
    // backend includes `zero` for a locale when the project propagates optional
    // plurals and for locales whose CLDR set requires it (ar/cy).
    return localeCategories.includes(parsed.category);
  };

  for (const [key, details] of Object.entries(sourceKeys)) {
    if (!isNeeded(key)) continue;

    if (typeof details === 'string') {
      if (
        details.toLowerCase().includes('wip_') ||
        details.toLowerCase().includes('_wip') ||
        details.toLowerCase().includes('__skip_translation__')
      ) {
        skippedKeys[key] = {
          value: details,
          reason: 'wip'
        };
        continue;
      }

      if (details.trim() === '') {
        skippedKeys[key] = {
          value: details,
          reason: 'blank_source'
        };
        continue;
      }

      if (!isSatisfied(key)) {
        missingKeys[key] = {
          value: details,
          sourceKey: key
        };
      }
      continue;
    }

    if (typeof details === 'boolean' || typeof details === 'number') {
      if (!hasConfigValue(targetKeys[key])) {
        missingKeys[key] = {
          value: details,
          sourceKey: key
        };
      }
      continue;
    }

    if (
      typeof details === 'object' && details !== null &&
      typeof details.value === 'string' &&
      (details.value.toLowerCase().includes('wip_') || details.value.toLowerCase().includes('_wip') ||
        details.value.toLowerCase().includes('__skip_translation__'))
    ) {
      skippedKeys[key] = {
        ...details,
        reason: 'wip'
      };
      continue;
    }

    if (
      typeof details === 'object' && details !== null &&
      typeof details.value === 'string' &&
      details.value.trim() === ''
    ) {
      skippedKeys[key] = {
        ...details,
        reason: 'blank_source'
      };
      continue;
    }

    if (!isSatisfied(key)) {
      if (typeof details === 'object' && details !== null && 'value' in details) {
        missingKeys[key] = {
          ...details,
          sourceKey: key
        };
      } else {
        missingKeys[key] = {
          value: details,
          sourceKey: key
        };
      }
    }
  }

  // Request the plural categories this locale needs that the SOURCE group does
  // not have (#636). English writes one/other; Polish also renders few and many,
  // and the loop above can only iterate keys the source already contains. Without
  // this the backend generates the categories but the Action never asks for them,
  // so pl.yml keeps two forms and Rails falls back to `other`.
  //
  // Only fires when the settings endpoint supplied localeCategories: a JSON
  // source gets `undefined` and behaves exactly as before.
  if (localeCategories) {
    const pluralBases = sourcePluralBases ?? yamlPluralGroupBases(sourceKeys);

    // Stamp real plural forms the way the importer does, so a group that first
    // reaches the backend through translate (a new group in a PR) is recognised
    // as one and its target-only categories can be generated.
    for (const [key, entry] of Object.entries(missingKeys)) {
      const parsed = splitPluralKey(key);
      if (!parsed || !pluralBases.has(parsed.base)) continue;

      entry.metadata = { ...(entry.metadata ?? {}), ...yamlPluralMetadata(parsed.base, parsed.category) };
    }

    const seenBases = new Set<string>();

    for (const key of Object.keys(sourceKeys)) {
      const parsed = splitPluralKey(key);
      if (!parsed || !pluralBases.has(parsed.base)) continue;
      if (seenBases.has(parsed.base)) continue;
      seenBases.add(parsed.base);

      const otherKey = `${parsed.base}.other`;
      const otherDetails = sourceKeys[otherKey];
      if (otherDetails === undefined) continue;

      const otherValue =
        typeof otherDetails === 'object' && otherDetails !== null && 'value' in otherDetails
          ? otherDetails.value
          : otherDetails;
      if (typeof otherValue !== 'string' || otherValue.trim() === '') continue;

      for (const category of localeCategories) {
        const synthesised = `${parsed.base}.${category}`;
        if (synthesised in sourceKeys) continue;
        if (synthesised in missingKeys || synthesised in skippedKeys) continue;
        if (hasValue(targetKeys[synthesised])) continue;

        missingKeys[synthesised] = {
          value: otherValue,
          sourceKey: otherKey
        };
      }
    }
  }

  return { missingKeys, skippedKeys };
}

/**
 * Find all missing translations grouped by locale and source file
 * @param sourceFiles Array of source translation files
 * @param targetFilesByLocale Record of target files grouped by locale
 * @param config Project configuration with sourceLocale and outputLocales
 * @param verbose Whether to show verbose output
 * @param logger Optional logger for console output
 * @param filterOptions Optional filters applied before diffing source/target keys
 * @returns Missing translations by locale and source file, plus a list of removed keys
 */
export function findMissingTranslationsByLocale(
  sourceFiles: TranslationFile[],
  targetFilesByLocale: Record<string, TranslationFile[]>,
  config: { sourceLocale: string; outputLocales: string[]; localePluralCategories?: Record<string, string[]> },
  verbose: boolean,
  logger: { log: (message?: any, ...optionalParams: any[]) => void } = console,
  filterOptions?: { ignoreMatcher?: (keyName: string) => boolean }
): {
  missing: Record<string, MissingLocaleEntry>;
  removed: RemovedKey[];
} {
  const missingByLocale: Record<string, MissingLocaleEntry> = {};
  const allRemoved: RemovedKey[] = [];
  const matcher = filterOptions?.ignoreMatcher;

  for (const sourceFile of sourceFiles) {
    if (!sourceFile.content) continue;

    const sourceContentRaw = Buffer.from(sourceFile.content, 'base64').toString();
    const sourceContent = parseFile(sourceContentRaw, sourceFile.format, sourceFile.path);
    const sourceWrapper = sourceContent[config.sourceLocale];
    const sourceTree = sourceWrapper && typeof sourceWrapper === 'object' && !Array.isArray(sourceWrapper)
      ? sourceWrapper
      : sourceContent;
    const sourceKeys = flattenTranslations(sourceTree, '', sourceFile.format);
    const sourcePluralBases = yamlPluralGroupBasesFromTree(sourceTree);

    let effectiveSourceKeys = sourceKeys;
    if (matcher) {
      const { kept, removed } = filterKeys(sourceKeys, matcher);
      effectiveSourceKeys = kept;
      for (const name of removed) allRemoved.push({ name });
    }

    for (const targetLocale of config.outputLocales) {
      const targetFiles = targetFilesByLocale[targetLocale] || [];
      const result = processLocaleTranslations(
        effectiveSourceKeys,
        targetLocale,
        targetFiles,
        sourceFile,
        config.sourceLocale,
        matcher,
        config.localePluralCategories?.[targetLocale],
        sourcePluralBases
      );

      if (result.targetRemoved && result.targetRemoved.length > 0) {
        for (const name of result.targetRemoved) {
          allRemoved.push({ name, locale: targetLocale });
        }
      }

      if (Object.keys(result.missingKeys).length > 0) {
        const sourceFilePath = sourceFile.path;
        const localeSourceKey = `${targetLocale}:${sourceFilePath}`;

        // Create or update the entry for this locale and source file
        if (!missingByLocale[localeSourceKey]) {
          missingByLocale[localeSourceKey] = {
            locale: targetLocale,
            path: sourceFilePath,
            targetPath: result.targetPath,
            keys: {},
            keyCount: 0
          };
        }

        // Now it's safe to update since we made sure it exists
        const entry = missingByLocale[localeSourceKey];
        entry.keys = {
          ...entry.keys,
          ...result.missingKeys
        };
        entry.keyCount = (entry.keyCount || 0) + Object.keys(result.missingKeys).length;
      }

      if (verbose && Object.keys(result.skippedKeys).length > 0) {
        const wipCount = Object.values(result.skippedKeys).filter((d) => d.reason === 'wip').length;
        const blankCount = Object.values(result.skippedKeys).filter((d) => d.reason === 'blank_source').length;
        const parts: string[] = [];
        if (wipCount > 0) parts.push(`${wipCount} marked as WIP`);
        if (blankCount > 0) parts.push(`${blankCount} blank source placeholders`);
        logger.log(`\nℹ Skipped ${Object.keys(result.skippedKeys).length} keys (${parts.join(', ')}) in ${sourceFile.path}`);
      }
    }
  }

  return { missing: missingByLocale, removed: allRemoved };
}

function sourceFileComments(sourceFile: TranslationFile): KeyComments | undefined {
  if (!['yml', 'yaml'].includes(sourceFile.format.toLowerCase()) || !sourceFile.content) return undefined;
  return readSourceYamlComments(Buffer.from(sourceFile.content, 'base64').toString(), sourceFile.locale);
}

// A generated plural form is translated from its group's .other, which carries the description.
function commentsForKeys(
  fileComments: KeyComments,
  keys: Record<string, TranslationWithMetadata | { value: TranslationPrimitiveValue }>
): KeyComments {
  const names = Object.entries(keys).flatMap(([name, value]) =>
    'sourceKey' in value && typeof value.sourceKey === 'string' ? [name, value.sourceKey] : [name]
  );
  return Object.fromEntries(names.filter(name => fileComments[name]).map(name => [name, fileComments[name]]));
}

/**
 * Batch missing keys by source file (optimized for unique key sets)
 * @param sourceFiles Array of source translation files
 * @param missingByLocale Record of missing keys by locale and source file
 * @returns Result containing batches and errors
 */
export function batchKeysWithMissing(
  sourceFiles: TranslationFile[],
  missingByLocale: Record<string, MissingLocaleEntry>
): BatchResult {
  const MAX_BATCH_SIZE = 200;
  const batches: TranslationBatch[] = [];
  const errors: BatchError[] = [];

  interface SourceFileData {
    localeEntries: string[];
    locales: Set<string>;
    keys: Record<string, Record<string, any>>;
  }

  const entriesBySourceFile: Record<string, SourceFileData> = {};

  // Group entries by source file (back to original approach for predictable behavior)
  for (const [localeSourceKey, entry] of Object.entries(missingByLocale)) {
    const { path: sourceFilePath } = entry;

    if (!entriesBySourceFile[sourceFilePath]) {
      entriesBySourceFile[sourceFilePath] = {
        localeEntries: [],
        locales: new Set(),
        keys: {}
      };
    }

    entriesBySourceFile[sourceFilePath].localeEntries.push(localeSourceKey);
    entriesBySourceFile[sourceFilePath].locales.add(entry.locale);

    for (const [key, value] of Object.entries(entry.keys)) {
      if (!entriesBySourceFile[sourceFilePath].keys[key]) {
        entriesBySourceFile[sourceFilePath].keys[key] = {};
      }
      entriesBySourceFile[sourceFilePath].keys[key][entry.locale] = value;
    }
  }

  // Process each source file
  for (const [sourceFilePath, data] of Object.entries(entriesBySourceFile)) {
    const sourceFile = sourceFiles.find(f => f.path === sourceFilePath);

    if (!sourceFile) {
      errors.push({
        type: 'missing_source_file',
        message: `No source file found for path: ${sourceFilePath}`,
        path: sourceFilePath
      });
      continue;
    }

    const allKeys = Object.entries(data.keys);
    const chunkedKeys: Array<Array<[string, Record<string, TranslationValue>]>> = [];

    // Chunk on plural-group boundaries. A form that lands in a different batch
    // than its siblings arrives as a partial payload, which leaves the entry
    // half-written and, for a fuzzy entry, never clears its flag.
    // Only gettext catalogs use the __plural_N suffix to mean "another form of
    // the same entry"; elsewhere it is an ordinary key name. Grouped by base key
    // rather than adjacency, since merging several locales can interleave a
    // family's forms. A family larger than the cap is still split: the cap is a
    // request-size limit, not something to bypass.
    const isPoFormat = ['po', 'pot'].includes(sourceFile.format.toLowerCase());
    const groups: Array<Array<[string, Record<string, TranslationValue>]>> = [];

    if (isPoFormat) {
      const groupsByBase = new Map<string, Array<[string, Record<string, TranslationValue>]>>();
      for (const entry of allKeys) {
        const base = entry[0].replace(PLURAL_SUFFIX_REGEX, '');
        const group = groupsByBase.get(base);
        if (group) {
          group.push(entry);
        } else {
          groupsByBase.set(base, [entry]);
        }
      }
      for (const group of groupsByBase.values()) {
        for (let i = 0; i < group.length; i += MAX_BATCH_SIZE) {
          groups.push(group.slice(i, i + MAX_BATCH_SIZE));
        }
      }
    } else {
      for (const entry of allKeys) {
        groups.push([entry]);
      }
    }

    let chunk: Array<[string, Record<string, TranslationValue>]> = [];
    for (const group of groups) {
      if (chunk.length > 0 && chunk.length + group.length > MAX_BATCH_SIZE) {
        chunkedKeys.push(chunk);
        chunk = [];
      }
      chunk.push(...group);
    }
    if (chunk.length > 0) {
      chunkedKeys.push(chunk);
    }

    const fileComments = sourceFileComments(sourceFile);

    for (const keyChunk of chunkedKeys) {
      const contentObj: { keys: Record<string, TranslationWithMetadata | { value: TranslationPrimitiveValue }> } = { keys: {} };

      for (const [key, translations] of keyChunk) {
        const value: TranslationValue = Object.values(translations)[0];

        contentObj.keys[key] = typeof value === 'object' && value !== null && 'value' in value
          ? value
          : { value: extractPrimitiveValue(value) };
      }

      batches.push({
        sourceFilePath,
        sourceFile: {
          path: sourceFile.path,
          format: sourceFile.format,
          content: Buffer.from(JSON.stringify(contentObj)).toString('base64'),
          ...(sourceFile.multiLanguage === true && { multi_language: true }),
          ...(fileComments && { comments: commentsForKeys(fileComments, contentObj.keys) })
        },
        localeEntries: data.localeEntries,
        locales: Array.from(data.locales)
      });
    }
  }

  return { batches, errors };
}

const PATH_SEPARATORS = /[\\/]/;

// Only a locale that stands alone in the name is swapped: "document.en" becomes
// "document.sv", while the "en" inside "document" or "tenant" is left alone.
function swapLocaleInName(name: string, sourceLocale: string, targetLocale: string): string {
  const escaped = sourceLocale.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return name.replace(new RegExp(`(^|[._-])${escaped}(?=$|[._-])`, 'g'), `$1${targetLocale}`);
}

/**
 * Find a target file that corresponds to the source file
 * @param targetFiles Array of target translation files
 * @param targetLocale The target locale
 * @param sourceFile The source file
 * @param sourceLocale The source locale
 * @returns The matching target file, or undefined if not found
 */
export function findTargetFile(
  targetFiles: TranslationFile[],
  targetLocale: string,
  sourceFile: TranslationFile,
  sourceLocale: string
): TranslationFile | undefined {
  const expectedBaseName = swapLocaleInName(
    path.basename(sourceFile.path, path.extname(sourceFile.path)),
    sourceLocale,
    targetLocale
  );

  // First try exact directory matching (existing logic)
  let found = targetFiles.find(f =>
    f.locale === targetLocale &&
    path.dirname(f.path) === path.dirname(sourceFile.path) &&
    path.basename(f.path, path.extname(f.path)) === expectedBaseName
  );

  if (found) return found;

  // Then try filename-based matching regardless of directory (existing logic)
  found = targetFiles.find(f => {
    if (f.locale !== targetLocale) return false;

    const basenameMatches = path.basename(f.path, path.extname(f.path)) === expectedBaseName;

    if (!basenameMatches) return false;

    // .pot template files are special: they can live in a different directory
    // than their .po counterparts (e.g., locales/base.pot → locales/sv/LC_MESSAGES/base.po)
    const isTemplateFile = path.extname(sourceFile.path).toLowerCase() === POT_EXTENSION;
    if (isTemplateFile) {
      return true;
    }

    // For all other files, require exact directory structure matching
    return path.dirname(f.path) === path.dirname(sourceFile.path);
  });

  if (found) return found;

  const sourceDirParts = path.dirname(sourceFile.path).split(PATH_SEPARATORS);
  const sourceFileBaseName = path.basename(sourceFile.path, path.extname(sourceFile.path));

  // Third fallback: Handle locale-in-path patterns (e.g., translations/sv/LC_MESSAGES/django.po)
  // 1. Locale must be part of the directory path
  // 2. Base paths (before locale) must match exactly
  // 3. Filenames must match
  return targetFiles.find(f => {
    if (f.locale !== targetLocale) return false;

    // Handle cases where files are in different subdirectories
    const targetDirParts = path.dirname(f.path).split(PATH_SEPARATORS);
    const targetFileBaseName = path.basename(f.path, path.extname(f.path));

    // locales/en/en.json ↔ locales/sv/sv.json: folders may differ only where the
    // locale sits, or countries/en.yml pairs with pressroom/sv.yml.
    if (sourceFileBaseName === sourceLocale && targetFileBaseName === targetLocale) {
      return sourceDirParts.length === targetDirParts.length &&
        sourceDirParts.every((part, i) =>
          part === targetDirParts[i] || (part === sourceLocale && targetDirParts[i] === targetLocale)
        );
    }

    // Nested directory structure
    if (sourceDirParts.includes(sourceLocale) && targetDirParts.includes(targetLocale)) {
      const sourceBasePath = sourceDirParts.slice(0, sourceDirParts.indexOf(sourceLocale)).join(path.sep);
      const targetBasePath = targetDirParts.slice(0, targetDirParts.indexOf(targetLocale)).join(path.sep);

      return sourceBasePath === targetBasePath &&
        sourceFileBaseName === targetFileBaseName;
    }

    return false;
  });
}

/**
 * Generate a target file path based on source file and locales
 * @param sourceFile The source translation file
 * @param targetLocale The target locale
 * @param sourceLocale The source locale
 * @returns The generated target file path
 */
export function generateTargetPath(
  sourceFile: TranslationFile,
  targetLocale: string,
  sourceLocale: string
): string {
  const sourceExt = path.extname(sourceFile.path);
  const sourceDir = path.dirname(sourceFile.path);
  const sourceName = path.basename(sourceFile.path, sourceExt);

  // Case 1: File is named exactly as the source locale (e.g., "en.yml")
  if (sourceName === sourceLocale) {
    return path.join(sourceDir, `${targetLocale}${sourceExt}`);
  }

  // Case 2: File ends with .locale (e.g., "translations.en.yml")
  if (sourceName.endsWith(`.${sourceLocale}`)) {
    const baseName = sourceName.slice(0, -(sourceLocale.length + 1));
    return path.join(sourceDir, `${baseName}.${targetLocale}${sourceExt}`);
  }

  // Case 3: File uses hyphen-locale format (e.g., "translations-en.yml")
  if (sourceName.endsWith(`-${sourceLocale}`)) {
    const baseName = sourceName.slice(0, -(sourceLocale.length + 1));
    return path.join(sourceDir, `${baseName}-${targetLocale}${sourceExt}`);
  }

  // Case 4: Source locale is a directory name
  const sourceParentDir = path.basename(sourceDir);
  if (sourceParentDir === sourceLocale) {
    const grandParentDir = path.dirname(sourceDir);
    return path.join(grandParentDir, targetLocale, path.basename(sourceFile.path));
  }

  return path.join(sourceDir, `${swapLocaleInName(sourceName, sourceLocale, targetLocale)}${sourceExt}`);
}

// Each path the target of a source could have in a locale folder layout: one
// locale folder swapped for the target locale, plus a file named after the locale.
function localeFolderTargetPaths(sourcePath: string, sourceLocale: string, targetLocale: string): string[] {
  const folders = path.dirname(sourcePath).split(path.sep);
  const extension = path.extname(sourcePath);
  const fileName = path.basename(sourcePath, extension) === sourceLocale
    ? `${targetLocale}${extension}`
    : path.basename(sourcePath);

  return folders.flatMap((folder, i) => folder === sourceLocale
    ? [[...folders.slice(0, i), targetLocale, ...folders.slice(i + 1), fileName].join(path.sep)]
    : []
  );
}

/**
 * Finds the one source file whose target path is exactly this target: the same
 * file for a multi-language file, the generated target path, or the source with
 * its locale folder swapped. No match, or more than one, finds nothing.
 */
export function findSourceFileForTarget(
  targetPath: string,
  targetLocale: string,
  sourceFiles: TranslationFile[],
  sourceLocale: string
): TranslationFile | undefined {
  const target = path.resolve(targetPath);
  if (isDocumentPath(targetPath)) {
    return sourceFiles.find(sourceFile => {
      const articleTarget = sourceFile.documentFormat && documentTargetPath(sourceFile.path, targetLocale, [sourceLocale]);
      return articleTarget ? path.resolve(articleTarget) === target : false;
    });
  }

  const matches = sourceFiles.filter(sourceFile => {
    const resolved = { ...sourceFile, path: path.resolve(sourceFile.path) };
    const candidates = resolved.multiLanguage
      ? [resolved.path]
      : [generateTargetPath(resolved, targetLocale, sourceLocale), ...localeFolderTargetPaths(resolved.path, sourceLocale, targetLocale)];
    return candidates.includes(target);
  });
  const matchedPaths = new Set(matches.map(match => path.resolve(match.path)));
  return matchedPaths.size === 1 ? matches[0] : undefined;
}

/**
 * Process target content to extract translation keys
 * @param targetContent The target content object
 * @param targetLocale The target locale
 * @returns Flattened translations
 */
export function processTargetContent(
  targetContent: Record<string, any>,
  targetLocale: string,
  format?: string
): Record<string, any> {
  // Check null, undefined, non-objects, and arrays
  if (!targetContent || typeof targetContent !== 'object' || Array.isArray(targetContent)) {
    return {};
  }
  if (targetContent[targetLocale]) {
    return flattenTranslations(targetContent[targetLocale], '', format);
  }
  return flattenTranslations(targetContent, '', format);
}

/**
 * Interface for the result of processing locale translations
 */
export interface ProcessLocaleResult {
  targetPath: string;
  missingKeys: Record<string, SourceKeyDetails>;
  skippedKeys: Record<string, SkippedKeyDetails>;
  targetFile?: TranslationFile;
}

/**
 * Process translations for a specific locale
 * @param sourceKeys The source translation keys
 * @param targetLocale The target locale
 * @param targetFiles Array of target translation files
 * @param sourceFile The source file
 * @param sourceLocale The source locale
 * @param matcher Optional ignore matcher applied to target keys before diffing
 * @returns Result with target path, missing/skipped keys, and any target keys filtered by the matcher
 */
export function processLocaleTranslations(
  sourceKeys: Record<string, any>,
  targetLocale: string,
  targetFiles: TranslationFile[],
  sourceFile: TranslationFile,
  sourceLocale: string,
  matcher?: (keyName: string) => boolean,
  localeCategories?: string[],
  sourcePluralBases?: Set<string>
): ProcessLocaleResult & { targetRemoved?: string[] } {
  try {
    const targetFile = findTargetFile(targetFiles, targetLocale, sourceFile, sourceLocale);
    let targetKeys: Record<string, any> = {};
    let targetPath = '';

    if (targetFile) {
      const targetContentRaw = Buffer.from(targetFile.content || '', 'base64').toString();
      const targetContent = parseFile(targetContentRaw, targetFile.format, targetFile.path);
      targetKeys = processTargetContent(targetContent, targetLocale, targetFile.format);
      targetPath = targetFile.path;
    } else {
      targetPath = generateTargetPath(sourceFile, targetLocale, sourceLocale);
    }

    let targetRemoved: string[] = [];
    if (matcher) {
      const { kept, removed } = filterKeys(targetKeys, matcher);
      targetKeys = kept;
      targetRemoved = removed;
    }

    // Use .po-specific missing detection for .po/.pot files
    const isPoFile = sourceFile.path.endsWith('.po') || sourceFile.path.endsWith('.pot') ||
                      targetPath.endsWith('.po') || targetPath.endsWith('.pot');
    let missingKeys: Record<string, SourceKeyDetails> = {};
    let skippedKeys: Record<string, SkippedKeyDetails> = {};

    if (isPoFile && sourceFile.content && targetFile?.content) {
      const sourceContentRaw = Buffer.from(sourceFile.content, 'base64').toString();
      const targetContentRaw = Buffer.from(targetFile.content, 'base64').toString();
      const missingPoTranslations = findMissingPoTranslations(sourceContentRaw, targetContentRaw);

      // Convert the .po missing results to the expected format
      missingPoTranslations.forEach(missing => {
        const key = missing.isPlural
          ? missing.key
          : (missing.context ? createUniqueKey(missing.key, missing.context) : missing.key);

        // Extract plural index from key name (e.g., "book__plural_2" -> 2)
        const pluralMatch = missing.key.match(new RegExp(`${PLURAL_PREFIX}(\\d+)$`));
        const pluralIndex = pluralMatch ? parseInt(pluralMatch[1]) : 0;

        // Extract base msgid for plural forms (remove __plural_X suffix)
        const baseMsgid = missing.key.replace(new RegExp(`${PLURAL_PREFIX}\\d+$`), '');

        const entryData: SourceKeyDetails = {
          value: missing.value,
          sourceKey: key,
          context: missing.context
        };

        if (missing.isPlural || missing.metadata) {
          const pluralMetadata = missing.isPlural
            ? {
              po_plural: true,
              plural_index: pluralIndex,
              ...(pluralIndex === 0
                ? { msgid_plural: missing.pluralForm }
                : { msgid: baseMsgid })
            }
            : {};

          entryData.metadata = {
            ...pluralMetadata,
            ...missing.metadata
          };
        }

        missingKeys[key] = entryData;
      });
    } else {
      // For other file types (yml, json), use the generic missing detection.
      // Plural-cardinality awareness (#432) is YAML-only: a Rails YAML plural
      // nests CLDR categories (BASE.one/BASE.other); JSON has no such convention,
      // so it keeps exact-name matching to avoid misreading an `errors.other` key.
      const isYamlFile = sourceFile.format === 'yml' || sourceFile.format === 'yaml' ||
                          sourceFile.path.endsWith('.yml') || sourceFile.path.endsWith('.yaml');
      const result = findMissingTranslations(
        sourceKeys,
        targetKeys,
        isYamlFile ? localeCategories : undefined,
        isYamlFile ? sourcePluralBases : undefined
      );
      missingKeys = result.missingKeys;
      skippedKeys = result.skippedKeys;
    }

    return {
      targetPath,
      missingKeys,
      skippedKeys,
      targetFile,
      targetRemoved
    };
  } catch (error: any) {
    throw new Error(`Failed to process translations for ${targetLocale}: ${error.message}`);
  }
}
