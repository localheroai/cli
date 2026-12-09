import { readFileSync } from 'fs';
import chalk from 'chalk';
import type { ProjectConfig, TranslationFile } from '../types/index.js';
import {
  isGitAvailable,
  getBaseBranch,
  resolveCompareRef,
  diffFileKeys,
  extractLocaleContent,
  flatValuesAt,
  getAddedOutputLocales
} from './git-changes.js';
import { commitsChanging, type FileCommit } from './translate-commits.js';
import { parseFile, flattenTranslations } from './files.js';
import { findTargetFile } from './translation-utils.js';
import { recordUnreadableFile } from './unreadable-files.js';
import { documentTargetPath, WIRE_FORMAT_MARKDOWN } from './documents.js';

export interface TargetChange {
  key: string;
  status: 'added' | 'updated' | 'reverted';
  value: string;
  old_value?: string | null;
  source_value?: string;
  aligned_source?: string;
  aligned_from_digest?: string;
  trigger_locale?: string;
}

export interface TargetChangeFile {
  path: string;
  source_path: string;
  locale: string;
  format: string;
  changes: TargetChange[];
}

const MAX_TOTAL_CHANGES = 1000;
const PO_FORMATS = new Set(['po', 'pot']);

/**
 * Detect target translations the PR adds or changes, by diffing each target
 * file against the merge-base of the configured base branch. Powers the
 * bring-your-own-translations flow (backend pull_request_imports endpoint).
 *
 * Returns null when git or the base branch is unavailable, or the change cap
 * is exceeded (callers should skip ingestion). Returns [] when nothing changed.
 */
export function detectTargetChanges(
  sourceFiles: TranslationFile[],
  targetFilesByLocale: Record<string, TranslationFile[]>,
  config: ProjectConfig,
  verbose: boolean,
  ignoreMatcher?: (keyName: string) => boolean
): TargetChangeFile[] | null {
  if (!isGitAvailable()) {
    return skipIngestion('git is not available');
  }

  const baseBranch = getBaseBranch(config);
  const resolvedRef = resolveCompareRef(baseBranch, verbose);
  if (!resolvedRef) {
    return skipIngestion(`base branch '${baseBranch}' not found`);
  }

  const result: TargetChangeFile[] = [];
  let totalChanges = 0;
  const sourceValuesFor = buildSourceValueLookup(sourceFiles);
  const addedLocales = getAddedOutputLocales(config) ?? [];

  for (const [locale, targetFiles] of Object.entries(targetFilesByLocale)) {
    for (const targetFile of targetFiles) {
      const detected = detectFileChanges(targetFile, resolvedRef, verbose);
      const changes = addedLocales.includes(locale) ? withoutOurValues(detected, targetFile, resolvedRef) : detected;
      if (changes.length === 0) continue;

      const sourcePath = sourcePathFor(targetFile, locale, sourceFiles, targetFiles, config);
      if (!sourcePath) {
        if (verbose) {
          console.log(chalk.dim(`  ${targetFile.path}: no matching source file, skipping ingestion`));
        }
        continue;
      }

      if (targetFile.documentFormat) {
        result.push(documentChangeFile(targetFile.path, sourcePath, locale, changes));
        continue;
      }

      totalChanges += changes.length;
      if (totalChanges > MAX_TOTAL_CHANGES) {
        return skipIngestion(`more than ${MAX_TOTAL_CHANGES} changed values`);
      }

      result.push({
        path: targetFile.path,
        source_path: sourcePath,
        locale,
        format: targetFile.format,
        changes: attachSourceValues(changes, sourceValuesFor(sourcePath))
      });
    }
  }

  for (const sourceFile of sourceFiles) {
    if (PO_FORMATS.has(sourceFile.format.toLowerCase())) continue;

    const allChanges = detectFileChanges(sourceFile, resolvedRef, verbose);
    let updatedChanges = allChanges.filter(c => c.status === 'updated');

    if (sourceFile.documentFormat) {
      if (updatedChanges.length > 0) {
        result.push(documentChangeFile(sourceFile.path, sourceFile.path, config.sourceLocale, updatedChanges));
      }
      continue;
    }

    if (ignoreMatcher) {
      updatedChanges = updatedChanges.filter(c => !ignoreMatcher(c.key));
    }

    if (updatedChanges.length === 0) continue;

    totalChanges += updatedChanges.length;
    if (totalChanges > MAX_TOTAL_CHANGES) {
      return skipIngestion(`more than ${MAX_TOTAL_CHANGES} changed values`);
    }

    result.push({
      path: sourceFile.path,
      source_path: sourceFile.path,
      locale: config.sourceLocale,
      format: sourceFile.format,
      // A source-pass change's new value IS the current source value; carrying it as
      // source_value lets the backend hydrate keys it has never imported (issue #442).
      changes: updatedChanges.map(c => ({ ...c, source_value: c.value }))
    });
  }

  return result;
}

// An article travels whole and is never hydrated from a source value. Articles stay
// outside the change limit, which guards key files against a runaway diff.
function documentChangeFile(
  filePath: string,
  sourcePath: string,
  locale: string,
  changes: TargetChange[]
): TargetChangeFile {
  return { path: filePath, source_path: sourcePath, locale, format: WIRE_FORMAT_MARKDOWN, changes };
}

function skipIngestion(reason: string): null {
  console.log(chalk.yellow(`Skipping translation ingestion and alignment: ${reason}`));
  return null;
}

/**
 * A language the branch added is filled by our translate commits. That text is
 * Localhero's own, not an edit to review, so a value is left out while our
 * commit is the last one that changed it. Whenever that cannot be told, every
 * change is sent, as for other languages.
 */
function withoutOurValues(changes: TargetChange[], targetFile: TranslationFile, mergeBase: string): TargetChange[] {
  if (changes.length === 0) return changes;

  try {
    const ours = valuesLastChangedByUs(commitsChanging(targetFile.path, mergeBase), targetFile);
    return changes.filter(change => ours.get(change.key) !== change.value);
  } catch {
    return changes;
  }
}

// Per key, the value of the newest commit (given newest first) that changed it, when that is ours.
function valuesLastChangedByUs(commits: FileCommit[], file: TranslationFile): Map<string, string> {
  const seen = new Set<string>();
  const ours = new Map<string, string>();
  for (const { commit, isTranslate } of commits) {
    const before = flatValuesAt(file, `${commit}^`) ?? {};
    for (const [key, value] of Object.entries(flatValuesAt(file, commit) ?? {})) {
      if (seen.has(key) || before[key] === value) continue;
      seen.add(key);
      if (isTranslate && typeof value === 'string') ours.set(key, value);
    }
  }
  return ours;
}

function detectFileChanges(
  targetFile: TranslationFile,
  resolvedRef: string,
  verbose: boolean
): TargetChange[] {
  try {
    const diff = diffFileKeys(targetFile, resolvedRef, verbose);
    if (!diff) return [];

    const { oldFlat, newFlat } = diff;
    const changes: TargetChange[] = [];

    for (const [key, value] of Object.entries(newFlat)) {
      // TargetChange.value is a string, so non-strings can't travel on the wire.
      // The source side does translate arrays, as one key holding the whole
      // sequence, so a hand-edited array here is not ingested as a human edit.
      if (typeof value !== 'string' || value === '') continue;
      // A blank article is never sent.
      if (targetFile.documentFormat && value.trim() === '') continue;

      const oldValue = oldFlat[key];
      if (typeof oldValue === 'string') {
        // Replacing one human value with another is an update with history.
        if (oldValue !== value) {
          changes.push({ key, status: 'updated', value, old_value: oldValue });
        }
      } else {
        // New key, or a null/empty placeholder being filled in: an addition.
        changes.push({ key, status: 'added', value });
      }
    }

    return changes;
  } catch (error) {
    recordUnreadableFile(targetFile.path);
    console.log(chalk.yellow(`  Skipping ${targetFile.path} from translation ingestion: ${(error as Error).message}`));
    return [];
  }
}

/**
 * Attach the current source-file value to each change so the backend can create
 * keys it has never imported (issue #442). Keys absent from the source file are
 * sent without source_value — the backend keeps its key_not_found behavior.
 */
function attachSourceValues(
  changes: TargetChange[],
  sourceValues: Record<string, any> | null
): TargetChange[] {
  if (!sourceValues) return changes;

  return changes.map(change => {
    const sourceValue = sourceValues[change.key];
    return typeof sourceValue === 'string' ? { ...change, source_value: sourceValue } : change;
  });
}

function buildSourceValueLookup(sourceFiles: TranslationFile[]) {
  const cache = new Map<string, Record<string, any> | null>();
  return (sourcePath: string): Record<string, any> | null => {
    if (!cache.has(sourcePath)) {
      cache.set(sourcePath, readSourceValues(sourcePath, sourceFiles));
    }
    return cache.get(sourcePath) ?? null;
  };
}

function readSourceValues(
  sourcePath: string,
  sourceFiles: TranslationFile[]
): Record<string, any> | null {
  const sourceFile = sourceFiles.find(f => f.path === sourcePath);
  if (!sourceFile || PO_FORMATS.has(sourceFile.format.toLowerCase())) return null;

  try {
    const content = readFileSync(sourceFile.path, 'utf-8');
    const parsed = parseFile(content, sourceFile.format, sourceFile.path);
    return flattenTranslations(extractLocaleContent(parsed, sourceFile.locale));
  } catch {
    return null;
  }
}

/**
 * Pair a target file back to its source file using the same matching the
 * missing-translations flow uses in the source→target direction.
 */
function sourcePathFor(
  targetFile: TranslationFile,
  locale: string,
  sourceFiles: TranslationFile[],
  targetFiles: TranslationFile[],
  config: ProjectConfig
): string | null {
  if (targetFile.multiLanguage) {
    return targetFile.path;
  }

  const sourceLocale = config.sourceLocale;
  if (targetFile.documentFormat) {
    const knownLocales = [sourceLocale, ...(config.outputLocales ?? [])];
    return sourceFiles.find(sourceFile =>
      sourceFile.documentFormat && documentTargetPath(sourceFile.path, locale, knownLocales) === targetFile.path
    )?.path ?? null;
  }

  const keyTargetFiles = targetFiles.filter(file => !file.documentFormat);
  const match = sourceFiles.find((sourceFile) => {
    if (sourceFile.documentFormat) return false;
    const paired = findTargetFile(keyTargetFiles, locale, sourceFile, sourceLocale);
    return paired?.path === targetFile.path;
  });

  return match?.path ?? null;
}
