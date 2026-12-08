import { execSync } from 'child_process';
import { readFileSync } from 'fs';
import nodePath from 'path';
import chalk from 'chalk';
import type { TranslationFile, ProjectConfig, KeyIdentifier } from '../types/index.js';
import type { MissingLocaleEntry } from './translation-utils.js';
import { splitPluralKey, yamlPluralGroupBasesFromKeys } from './translation-utils.js';
import { parseFile, flattenTranslations, extractLocaleFromPath } from './files.js';
import { PLURAL_SUFFIX_REGEX, extractBaseKeys } from './po-utils.js';
import { recordUnreadableFile } from './unreadable-files.js';
import { PROJECT_CONFIG_FILE } from './config.js';
import { localeCodesMatch } from './translation-processor.js';
import { documentFormatFor, documentLocale, isDocumentPath, patternNamesExtension, WIRE_FORMAT_MARKDOWN } from './documents.js';

type FileWithPath = { path: string };

const SUPPORTED_EXTENSIONS = ['.json', '.yml', '.yaml', '.po', '.pot'];

/**
 * Extract the content under the locale wrapper if present.
 * YAML/JSON files often have structure like { en: { key: value } }.
 * This extracts the inner object to get keys without the locale prefix.
 */
export function extractLocaleContent(
  obj: Record<string, any>,
  locale: string
): Record<string, any> {
  const wrapper = obj[locale];
  if (wrapper && typeof wrapper === 'object' && !Array.isArray(wrapper)) {
    return wrapper;
  }
  return obj;
}

/**
 * Git integration for --changed-only flag
 * This module filters translations to only include keys that changed in the current branch
 */

export function hasFileChanged(file: FileWithPath, baseBranch: string): boolean {
  try {
    const resolvedRef = resolveCompareRef(baseBranch);
    if (!resolvedRef) {
      return true;
    }
    const sanitizedPath = gitShowPath(file.path);
    const oldContent = execSync(`git show ${resolvedRef}:"${sanitizedPath}"`, {
      encoding: 'utf-8',
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'ignore']
    });
    const newContent = readFileSync(file.path, 'utf-8');
    return oldContent !== newContent;
  } catch {
    return true;
  }
}

export function filterFilesByGitChanges<T extends FileWithPath>(
  files: T[],
  config: ProjectConfig,
  verbose: boolean
): T[] | null {
  if (!isGitAvailable()) {
    if (verbose) {
      console.log(chalk.dim('Git not available - pushing all files'));
    }
    return null;
  }

  const baseBranch = getBaseBranch(config);
  if (!branchExists(baseBranch)) {
    if (verbose) {
      console.log(chalk.dim(`Base branch '${baseBranch}' not found - pushing all files`));
    }
    return null;
  }

  const changedFiles = files.filter(file => hasFileChanged(file, baseBranch));

  if (verbose) {
    const skipped = files.length - changedFiles.length;
    if (changedFiles.length > 0) {
      console.log(chalk.blue(`Detected ${changedFiles.length} changed file${changedFiles.length === 1 ? '' : 's'} (comparing against ${baseBranch})`));
      if (skipped > 0) {
        console.log(chalk.dim(`Skipped ${skipped} unchanged file${skipped === 1 ? '' : 's'}`));
      }
    }
  }

  return changedFiles;
}

export function filterByGitChanges(
  sourceFiles: TranslationFile[],
  missingByLocale: Record<string, MissingLocaleEntry>,
  config: ProjectConfig,
  verbose: boolean
): Record<string, MissingLocaleEntry> | null {
  try {
    if (!isGitAvailable()) {
      if (verbose) {
        console.log(chalk.dim('Git not available or not in a repository'));
      }
      return null;
    }

    const baseBranch = getBaseBranch(config);

    if (verbose) {
      console.log(chalk.blue(`Comparing against: ${baseBranch}`));
    }

    if (!branchExists(baseBranch)) {
      if (verbose) {
        console.log(chalk.yellow(`Base branch '${baseBranch}' not found`));
      }
      return null;
    }

    // Get changed keys from source files (per-file scoped)
    const changedKeysByFile = getChangedKeys(sourceFiles, baseBranch, verbose);

    if (changedKeysByFile === null) {
      if (verbose) {
        console.log(chalk.yellow('Could not determine changed keys (limit exceeded or error)'));
      }
      return null;
    }

    let totalChangedKeys = 0;
    for (const keys of changedKeysByFile.values()) {
      totalChangedKeys += keys.size;
    }

    if (totalChangedKeys === 0) {
      if (verbose) {
        console.log(chalk.dim('No changes detected in source files'));
      }
      return {};
    }

    if (verbose) {
      console.log(chalk.blue(`Found ${totalChangedKeys} changed key${totalChangedKeys === 1 ? '' : 's'}:`));

      const flatKeys: string[] = [];
      for (const [filePath, keys] of changedKeysByFile.entries()) {
        for (const key of keys) {
          flatKeys.push(`${filePath}:${key}`);
        }
      }
      const displayKeys = flatKeys.slice(0, 10);

      displayKeys.forEach(key => {
        console.log(chalk.dim(`  - ${key}`));
      });
      if (flatKeys.length > 10) {
        console.log(chalk.dim(`  ... and ${flatKeys.length - 10} more`));
      }
    }

    return filterMissing(missingByLocale, changedKeysByFile);
  } catch (error) {
    if (verbose) {
      const err = error as Error;
      console.log(chalk.yellow(`Filter by git failed: ${err.message}`));
    }
    return null;
  }
}

/**
 * Extract keys from PO/POT file parsed object
 * PO/POT files have structure: { msgid: { value: '...', metadata: ... } }
 * We extract just msgid -> value for comparison
 */
function extractPoKeys(poObject: Record<string, any>): Record<string, any> {
  const result: Record<string, any> = {};
  for (const [key, data] of Object.entries(poObject)) {
    // For PO/POT files, extract the value without creating nested .value keys
    result[key] = typeof data === 'object' && data !== null && data.value !== undefined ? data.value : data;
  }
  return result;
}

/**
 * With empty source msgstr (Django's default) every plural form is '' on both
 * sides, so a msgid_plural-only change would go unseen. Comparing each form
 * with its entry's msgid_plural marks the whole entry changed.
 */
function extractPoSourceKeys(poObject: Record<string, any>): Record<string, any> {
  const result = extractPoKeys(poObject);
  for (const [key, data] of Object.entries(poObject)) {
    if (!data?.metadata?.po_plural) continue;
    const singular = poObject[key.replace(PLURAL_SUFFIX_REGEX, '')];
    result[key] = { value: result[key], msgid_plural: singular?.metadata?.msgid_plural };
  }
  return result;
}

/**
 * Compare two flattened translation values structurally.
 *
 * flattenTranslations leaves arrays intact, and old/new come from separate
 * parseFile calls, so `===` on an array compares distinct objects and is always
 * false: every array key looked changed on every run.
 *
 * Mismatched types fall through to `===` and compare as changed. Over-reporting
 * is safe; silently missing a change is not.
 *
 * `seen` guards cyclic YAML aliases (`x: &x` / `- *x`), which the parser resolves
 * into self-referential arrays. Callers catch per-file and skip, so a stack
 * overflow here would silently drop every key in the file.
 */
export function valuesEqual(a: unknown, b: unknown, seen = new Map<unknown, Set<unknown>>()): boolean {
  if (a === b) return true;

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    if (isCycle(a, b, seen)) return true;
    for (let i = 0; i < a.length; i++) {
      // Hole-aware: `every` skips holes, so [ ,1] would match [undefined,1].
      if (Object.prototype.hasOwnProperty.call(a, i) !== Object.prototype.hasOwnProperty.call(b, i)) {
        return false;
      }
      if (!valuesEqual(a[i], b[i], seen)) return false;
    }
    return true;
  }

  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    if (aKeys.length !== Object.keys(b).length) return false;
    if (isCycle(a, b, seen)) return true;
    return aKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(b, key) && valuesEqual(a[key], b[key], seen)
    );
  }

  return false;
}

/**
 * True when this exact pair is already being compared higher up the stack.
 * Assuming equality is the standard structural-equality treatment of cycles:
 * the pair is equal unless some other branch proves otherwise.
 */
function isCycle(a: object, b: object, seen: Map<unknown, Set<unknown>>): boolean {
  const partners = seen.get(a);
  if (partners?.has(b)) return true;
  if (partners) {
    partners.add(b);
  } else {
    seen.set(a, new Set([b]));
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Check if git is available and we're in a repository
 */
export function isGitAvailable(): boolean {
  try {
    execSync('git rev-parse --git-dir', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Get changed keys for a project by comparing current branch to base branch
 * Returns Set of changed keys, or null if git is unavailable or base branch not found
 *
 * @param sourceFiles - Source translation files to compare
 * @param config - Project configuration
 * @param verbose - Whether to show verbose output
 * @returns Set of changed keys, or null if git unavailable/base branch not found
 */
export function getChangedKeysForProject(
  sourceFiles: TranslationFile[],
  config: ProjectConfig,
  verbose: boolean
): Set<string> | null {
  if (!isGitAvailable()) {
    return null;
  }

  const baseBranch = getBaseBranch(config);

  if (!branchExists(baseBranch)) {
    return null;
  }

  const perFile = getChangedKeys(sourceFiles, baseBranch, verbose);
  if (perFile === null) return null;

  // `pull --changed-only` filters target-file updates by bare key name,
  // so we flatten the per-file map. The cross-file false-positive bug
  // this avoids in `translate` doesn't apply here: `pull` is filtering
  // already-translated payloads coming back from the server, not
  // deciding which source files to send for translation.
  const flat = new Set<string>();
  for (const keys of perFile.values()) {
    for (const key of keys) {
      flat.add(key);
    }
  }
  return flat;
}

/**
 * Get base branch: the pull request's base on GitHub Actions (a stacked PR targets its parent
 * branch, not the default), else config, else main
 */
export function getBaseBranch(config: ProjectConfig): string {
  return process.env.GITHUB_BASE_REF
    || config.translationFiles?.baseBranch
    || 'main';
}

/**
 * Sanitize file path for use in git commands
 * Removes characters that could break out of quotes
 */
function sanitizeGitPath(path: string): string {
  return path.replace(/["'`$\\]/g, '');
}

/**
 * Path for a `git show <ref>:<path>` argument.
 *
 * Git resolves that path from the repository root, while every path the CLI
 * holds is relative to localhero.json, i.e. to the working directory. In a
 * monorepo the two differ, git finds nothing, and the run skips every file
 * while still reporting success (#779). A leading "./" makes git resolve
 * against the working directory instead.
 */
function gitShowPath(filePath: string): string {
  const relative = nodePath.isAbsolute(filePath)
    ? nodePath.relative(process.cwd(), filePath).split(nodePath.sep).join('/')
    : filePath;
  const sanitized = sanitizeGitPath(relative);
  return sanitized.startsWith('./') || sanitized.startsWith('../')
    ? sanitized
    : `./${sanitized}`;
}


/**
 * Check if a branch exists (local or remote)
 * Tries multiple resolution strategies to handle various git scenarios
 */
function branchExists(branch: string): boolean {
  return resolveBranchRef(branch) !== null;
}

/**
 * Resolve a branch name to its full ref, trying multiple strategies
 * Returns the resolved ref or null if not found
 */
function resolveBranchRef(branch: string): string | null {
  const strategies = [
    branch,
    `origin/${branch}`,
    `refs/remotes/origin/${branch}`
  ];

  for (const ref of strategies) {
    try {
      execSync(`git rev-parse --verify ${ref}`, { stdio: 'ignore' });
      return ref;
    } catch {
      continue;
    }
  }

  return null;
}

/**
 * Resolve the ref to compare against for "what did this branch introduce?".
 *
 * Returns the merge-base of the base branch and HEAD (the commit where the
 * branch diverged) so we attribute changes to the right side of the split.
 * Comparing against the base branch tip directly would treat commits made on
 * the base after the branch point as if they were on the branch.
 *
 * This matches the semantics of `git diff <base>...HEAD` (three-dot), which
 * is defined as "diff from merge-base to HEAD" in gitrevisions(7).
 *
 * Falls back to the base ref tip when merge-base cannot be computed — for
 * example on shallow clones where the real ancestor was pruned — so behavior
 * degrades to the pre-fix state rather than aborting `--changed-only`.
 */
export function resolveCompareRef(branch: string, verbose = false): string | null {
  const resolvedBase = resolveBranchRef(branch);
  if (!resolvedBase) return null;

  try {
    const mergeBase = execSync(`git merge-base ${resolvedBase} HEAD`, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'ignore']
    }).trim();

    if (mergeBase) {
      return mergeBase;
    }

    if (verbose) {
      console.log(chalk.yellow(`Could not find merge-base of ${resolvedBase} and HEAD — comparing against ${resolvedBase} tip. If your branch has been long-lived this can produce false-positive changes; consider deepening the fetch.`));
    }
    return resolvedBase;
  } catch {
    if (verbose) {
      console.log(chalk.yellow(`git merge-base failed for ${resolvedBase} — comparing against ${resolvedBase} tip. Check that the fetch depth covers the branch point.`));
    }
    return resolvedBase;
  }
}

/**
 * The output locales this branch added to localhero.json since it left the base
 * branch, or null when the base branch's localhero.json cannot be read.
 */
export function getAddedOutputLocales(config: ProjectConfig): string[] | null {
  try {
    const ref = resolveCompareRef(getBaseBranch(config));
    const content = ref && contentAt({ path: PROJECT_CONFIG_FILE }, ref);
    if (!content) return null;

    const baseValues: unknown = JSON.parse(content).outputLocales;
    if (!Array.isArray(baseValues)) return null;

    const baseLocales = baseValues.filter((value): value is string => typeof value === 'string');
    return config.outputLocales.filter(locale =>
      !baseLocales.some(baseLocale => localeCodesMatch(baseLocale, locale))
    );
  } catch {
    return null;
  }
}

export interface FileDiff {
  oldFlat: Record<string, any>;
  newFlat: Record<string, any>;
}

/**
 * Get the old (base branch) and new (working directory) flattened key maps for a file.
 * Returns null if the current file cannot be read/parsed (caller should skip).
 */
export function diffFileKeys(
  file: TranslationFile,
  resolvedRef: string,
  verbose: boolean
): FileDiff | null {
  return diffFlattened(file, resolvedRef, verbose, flattenFileContent);
}

/**
 * The diff that decides which source keys changed. Unlike diffFileKeys, its
 * values are for comparing only and never go on the wire.
 */
function diffSourceFileKeys(
  file: TranslationFile,
  resolvedRef: string,
  verbose: boolean
): FileDiff {
  return diffFlattened(file, resolvedRef, verbose, flattenSourceContent);
}

function diffFlattened(
  file: TranslationFile,
  resolvedRef: string,
  verbose: boolean,
  flatten: (content: string, file: FileLocation) => Record<string, any>
): FileDiff {
  const oldContent = contentAt(file, resolvedRef);
  if (oldContent === null && verbose) {
    console.log(chalk.dim(`  ${file.path}: new file (all keys changed)`));
  }
  const oldFlat = oldContent === null ? {} : flatten(oldContent, file);

  const newFlat = flatten(readFileSync(file.path, 'utf-8'), file);

  return { oldFlat, newFlat };
}

export type FileLocation = Pick<TranslationFile, 'path' | 'format' | 'locale'>;

/**
 * A file's flattened key map as committed at `ref`, or null when the ref does
 * not have the file.
 */
export function flatValuesAt(file: FileLocation, ref: string): Record<string, any> | null {
  const content = contentAt(file, ref);
  return content === null ? null : flattenFileContent(content, file);
}

/**
 * A file's content as committed at `ref`, or null when the ref does not have
 * the file.
 */
function contentAt(file: Pick<FileLocation, 'path'>, ref: string): string | null {
  try {
    // stderr is piped and git's locale pinned: the missing-at-ref check below reads git's English message
    return execSync(
      `git show ${ref}:"${gitShowPath(file.path)}"`,
      {
        encoding: 'utf-8',
        maxBuffer: 10 * 1024 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, LC_ALL: 'C' }
      }
    );
  } catch (error) {
    const err = error as Error;
    const missingAtRef = err.message.includes('exists on disk, but not in') || err.message.includes('does not exist');
    if (missingAtRef) return null;
    // A git failure is NOT an empty file: falling through would report every key
    // as added, and the backend trusts those. Callers catch per-file and skip.
    // An unparsable file throws when flattened, for the same reason.
    throw error;
  }
}

function flattenFileContent(content: string, file: FileLocation): Record<string, any> {
  const isPo = file.format === 'po' || file.format === 'pot';
  const parsed = parseFile(content, file.format, file.path);
  return isPo ? extractPoKeys(parsed) : flattenTranslations(extractLocaleContent(parsed, file.locale));
}

function flattenSourceContent(content: string, file: FileLocation): Record<string, any> {
  const isPo = file.format === 'po' || file.format === 'pot';
  if (!isPo) return flattenFileContent(content, file);
  return extractPoSourceKeys(parseFile(content, file.format, file.path));
}

/**
 * Get all changed keys from source files using object-based diff.
 * Compares parsed and flattened objects from base branch vs current working directory.
 */
/**
 * Returns a Map of source file path -> Set of keys changed in THAT file.
 *
 * Per-file scoping is critical: many repos have files that share top-level
 * key names (e.g. each email template has its own `subject`, `body`). A
 * flat global Set would cause a new key in one file to falsely match
 * missing translations of the same bare name in unrelated files.
 */
function getChangedKeys(
  sourceFiles: TranslationFile[],
  baseBranch: string,
  verbose: boolean
): Map<string, Set<string>> | null {
  const resolvedRef = resolveCompareRef(baseBranch, verbose);
  if (!resolvedRef) {
    return null;
  }

  const changedKeysByFile = new Map<string, Set<string>>();
  let totalChangedKeys = 0;
  const MAX_CHANGED_KEYS = 10000;

  for (const file of sourceFiles) {
    try {
      const { oldFlat, newFlat } = diffSourceFileKeys(file, resolvedRef, verbose);
      const fileChangedKeys: string[] = [];
      let totalChangedInFile = 0;
      const perFileSet = new Set<string>();

      for (const [key, value] of Object.entries(newFlat)) {
        if (!(key in oldFlat) || !valuesEqual(oldFlat[key], value)) {
          if (totalChangedKeys >= MAX_CHANGED_KEYS) {
            if (verbose) {
              console.log(chalk.yellow(`Warning: Exceeded ${MAX_CHANGED_KEYS} changed keys limit`));
            }
            return null;
          }

          perFileSet.add(key);
          totalChangedKeys++;
          totalChangedInFile++;

          if (verbose && fileChangedKeys.length < 5) {
            fileChangedKeys.push(key);
          }
        }
      }

      if (perFileSet.size > 0) {
        changedKeysByFile.set(file.path, perFileSet);
      }

      if (verbose && totalChangedInFile > 0) {
        console.log(chalk.dim(`  ${file.path}: ${totalChangedInFile} changed key${totalChangedInFile === 1 ? '' : 's'}`));
        for (const key of fileChangedKeys.slice(0, 5)) {
          const status = (key in oldFlat) ? 'modified' : 'new';
          console.log(chalk.dim(`    - ${key} (${status})`));
        }
        if (totalChangedInFile > 5) {
          console.log(chalk.dim(`    ... and ${totalChangedInFile - 5} more`));
        }
      }
    } catch (error) {
      recordUnreadableFile(file.path);
      if (verbose) {
        const err = error as Error;
        console.log(chalk.dim(`  Skipping ${file.path}: ${err.message}`));
      }
    }
  }

  return changedKeysByFile;
}

export interface PerFileDiff {
  added: KeyIdentifier[];
  removed: KeyIdentifier[];
}

const MAX_CHANGED_KEYS_TOTAL = 10000;

/**
 * Build added + removed identifier lists per source file in a single git pass.
 * Also enumerates source-language files entirely deleted in the PR via
 * `git diff --diff-filter=D --name-only` (renames excluded). Returns null on
 * failure (git unavailable, ref unresolved, combined cap exceeded).
 */
export function diffSourceFilesPerFile(
  sourceFiles: TranslationFile[],
  config: ProjectConfig,
  verbose: boolean
): Map<string, PerFileDiff> | null {
  if (!isGitAvailable()) {
    return null;
  }

  const baseBranch = getBaseBranch(config);
  const resolvedRef = resolveCompareRef(baseBranch, verbose);
  if (!resolvedRef) {
    return null;
  }

  const result = new Map<string, PerFileDiff>();
  let totalKeys = 0;

  const cap = (newTotal: number): boolean => {
    if (newTotal > MAX_CHANGED_KEYS_TOTAL) {
      if (verbose) {
        console.log(chalk.yellow(`Warning: Exceeded ${MAX_CHANGED_KEYS_TOTAL} changed keys limit`));
      }
      return true;
    }
    return false;
  };

  for (const file of sourceFiles) {
    try {
      const { oldFlat, newFlat } = diffSourceFileKeys(file, resolvedRef, false);
      const isPo = file.format === 'po' || file.format === 'pot';
      const added: KeyIdentifier[] = [];
      const removed: KeyIdentifier[] = [];

      for (const [key, value] of Object.entries(newFlat)) {
        if (!(key in oldFlat) || !valuesEqual(oldFlat[key], value)) {
          totalKeys++;
          if (cap(totalKeys)) return null;
          added.push(toIdentifier(key, isPo));
        }
      }

      for (const key of Object.keys(oldFlat)) {
        if (!(key in newFlat)) {
          totalKeys++;
          if (cap(totalKeys)) return null;
          removed.push(toIdentifier(key, isPo));
        }
      }

      if (added.length > 0 || removed.length > 0) {
        result.set(file.path, { added, removed });
      }
    } catch (error) {
      recordUnreadableFile(file.path);
      if (verbose) {
        const err = error as Error;
        console.log(chalk.dim(`  Skipping ${file.path} from manifest: ${err.message}`));
      }
    }
  }

  const deletedSyntheticFiles = enumerateDeletedSourceFiles(config, resolvedRef, verbose);
  for (const file of deletedSyntheticFiles) {
    if (result.has(file.path)) continue; // already handled by main loop
    try {
      const isPo = file.format === 'po' || file.format === 'pot';
      const oldFlat = readOldFlat(file, resolvedRef, verbose);
      if (!oldFlat) continue;

      const removed: KeyIdentifier[] = [];
      for (const key of Object.keys(oldFlat)) {
        totalKeys++;
        if (cap(totalKeys)) return null;
        removed.push(toIdentifier(key, isPo));
      }

      result.set(file.path, { added: [], removed });
    } catch (error) {
      recordUnreadableFile(file.path);
      if (verbose) {
        const err = error as Error;
        console.log(chalk.dim(`  Skipping deleted ${file.path}: ${err.message}`));
      }
    }
  }

  return result;
}

function readOldFlat(file: TranslationFile, resolvedRef: string, verbose: boolean): Record<string, any> | null {
  const sanitizedPath = gitShowPath(file.path);
  const isPo = file.format === 'po' || file.format === 'pot';

  try {
    const oldContent = execSync(
      `git show ${resolvedRef}:"${sanitizedPath}"`,
      { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] }
    );
    const oldObj = parseFile(oldContent, file.format, file.path);
    if (!oldObj) return {};
    const oldTranslations = isPo ? oldObj : extractLocaleContent(oldObj, file.locale);
    return isPo ? extractPoKeys(oldObj) : flattenTranslations(oldTranslations);
  } catch (error) {
    if (verbose) {
      console.log(chalk.dim(`  Could not read old content for ${file.path}: ${(error as Error).message}`));
    }
    return null;
  }
}

/**
 * Enumerate source-language translation files entirely deleted in the PR.
 * Returns synthetic TranslationFile entries; multi-language YAML/JSON is
 * detected by parsing the base-ref content and checking for a top-level
 * source-locale key. Renames (R*) are excluded.
 */
export function enumerateDeletedSourceFiles(
  config: ProjectConfig,
  resolvedRef: string,
  verbose: boolean
): TranslationFile[] {
  const sourceLocale = config.sourceLocale;
  if (!sourceLocale) return [];

  const configuredPaths = config.translationFiles?.paths || [];
  if (configuredPaths.length === 0) return [];

  const knownLocales = [sourceLocale, ...(config.outputLocales || [])];
  const localeRegex = config.translationFiles?.localeRegex;
  const multiLanguageEnabled = !!config.translationFiles?.multiLanguageFiles;

  let deletedPaths: string[] = [];
  try {
    // --relative makes git print paths relative to the working directory and
    // drop anything outside it, which is what the configured paths are relative
    // to. Without it a monorepo compared repo-root-relative output against
    // cwd-relative config and silently matched nothing (#779).
    const out = execSync(`git diff --diff-filter=D --name-only --relative ${resolvedRef}..HEAD`, {
      encoding: 'utf-8',
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'ignore']
    });
    deletedPaths = out.split('\n').map((p) => p.trim()).filter(Boolean);
  } catch (error) {
    if (verbose) {
      console.log(chalk.dim(`Could not enumerate deleted files: ${(error as Error).message}`));
    }
    return [];
  }
  if (deletedPaths.length === 0) return [];

  const synthetic: TranslationFile[] = [];

  for (const deletedPath of deletedPaths) {
    if (!isWithinConfiguredPaths(deletedPath, configuredPaths)) continue;

    const ext = pathExt(deletedPath);
    const documentFormat = documentFormatFor(deletedPath);
    if (documentFormat) {
      const optedIn = documentFormat === WIRE_FORMAT_MARKDOWN &&
        patternNamesExtension(config.translationFiles?.pattern, ext.slice(1));
      const locale = documentLocale(deletedPath, knownLocales);
      if (optedIn && locale?.toLowerCase() === sourceLocale.toLowerCase()) {
        synthetic.push({ path: deletedPath, format: ext.slice(1), locale: sourceLocale, documentFormat });
      }
      continue;
    }
    if (!SUPPORTED_EXTENSIONS.includes(ext)) continue;

    const format = ext.slice(1).toLowerCase();
    const isPo = format === 'po' || format === 'pot';

    if (isPo) {
      synthetic.push({ path: deletedPath, format, locale: sourceLocale });
      continue;
    }

    let pathLocale: string | null = null;
    try {
      pathLocale = extractLocaleFromPath(deletedPath, localeRegex, knownLocales);
    } catch {
      pathLocale = null;
    }
    if (pathLocale && pathLocale.toLowerCase() === sourceLocale.toLowerCase()) {
      synthetic.push({ path: deletedPath, format, locale: sourceLocale });
      continue;
    }
    if (pathLocale && pathLocale.toLowerCase() !== sourceLocale.toLowerCase()) {
      continue;
    }

    if (multiLanguageEnabled) {
      try {
        const oldContent = execSync(
          `git show ${resolvedRef}:"${gitShowPath(deletedPath)}"`,
          { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] }
        );
        const parsed = parseFile(oldContent, format, deletedPath);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as any)[sourceLocale]) {
          synthetic.push({
            path: deletedPath,
            format,
            locale: sourceLocale,
            hasLanguageWrapper: true,
            multiLanguage: true
          });
        }
      } catch (error) {
        if (verbose) {
          console.log(chalk.dim(`  Skipping deleted ${deletedPath} (parse): ${(error as Error).message}`));
        }
      }
    }
  }

  return synthetic;
}

function pathExt(p: string): string {
  const dot = p.lastIndexOf('.');
  return dot < 0 ? '' : p.slice(dot).toLowerCase();
}

function isWithinConfiguredPaths(filePath: string, configuredPaths: string[]): boolean {
  return configuredPaths.some((cp) => {
    if (!cp) return false;
    const normalized = cp.endsWith('/') ? cp : `${cp}/`;
    return filePath === cp || filePath.startsWith(normalized);
  });
}

function toIdentifier(key: string, isPo: boolean): KeyIdentifier {
  const identifier: KeyIdentifier = { name: key };
  if (isPo) {
    const pipeIndex = key.indexOf('|');
    if (pipeIndex > 0) {
      identifier.context = key.substring(0, pipeIndex);
      identifier.name = key.substring(pipeIndex + 1);
    }
  }
  return identifier;
}

// ignoreKeys has no PO support (see the warning in import-service), so the
// manifest must leave PO files alone rather than filter them on names that do
// not correspond to what translation processing matched.
const PO_MANIFEST_FORMATS = new Set([ 'po', 'pot' ]);

export function getChangedKeysPerFile(
  sourceFiles: TranslationFile[],
  config: ProjectConfig,
  verbose: boolean
): Map<string, KeyIdentifier[]> | null {
  const perFile = diffSourceFilesPerFile(sourceFiles, config, verbose);
  if (perFile === null) return null;

  const out = new Map<string, KeyIdentifier[]>();
  for (const [path, { added }] of perFile.entries()) {
    if (added.length > 0) {
      out.set(path, added);
    }
  }
  return out;
}

export function getRemovedKeysPerFile(
  sourceFiles: TranslationFile[],
  config: ProjectConfig,
  verbose: boolean
): Map<string, KeyIdentifier[]> | null {
  const perFile = diffSourceFilesPerFile(sourceFiles, config, verbose);
  if (perFile === null) return null;

  const out = new Map<string, KeyIdentifier[]>();
  for (const [path, { removed }] of perFile.entries()) {
    if (removed.length > 0) {
      out.set(path, removed);
    }
  }
  return out;
}

/**
 * Build the manifest payload for the finalize endpoint.
 * Wraps getChangedKeysPerFile and converts to a plain object suitable for JSON.
 *
 * Returns null on failure (signals CLI should skip finalize).
 * Returns {} when all files were checked but have zero changes.
 */
export function getManifestForFinalize(
  sourceFiles: TranslationFile[],
  config: ProjectConfig,
  verbose: boolean,
  ignoreMatcher?: (keyName: string) => boolean
): Record<string, KeyIdentifier[]> | null {
  const perFile = getChangedKeysPerFile(sourceFiles, config, verbose);
  if (perFile === null) {
    return null;
  }

  return Object.fromEntries(filterIgnoredKeys(perFile, sourceFiles, ignoreMatcher));
}

/**
 * Drop keys the user asked us to ignore, and any file left with none.
 *
 * The manifest is what the backend reconciles a PR against, so an ignored key
 * left in it comes back as "not sent for translation" — technically true and
 * useless, since the user is the one who said not to send it.
 */
function filterIgnoredKeys(
  perFile: Map<string, KeyIdentifier[]>,
  sourceFiles: TranslationFile[],
  ignoreMatcher?: (keyName: string) => boolean
): Map<string, KeyIdentifier[]> {
  if (!ignoreMatcher) return perFile;

  const formatByPath = new Map(
    sourceFiles.map((file) => [ file.path, file.format?.toLowerCase() ])
  );

  const out = new Map<string, KeyIdentifier[]>();
  for (const [path, keys] of perFile.entries()) {
    // An article's one key is its file name; ignoreKeys names keys inside key files.
    // ignoreKeys does not support PO files (import-service warns about this),
    // and PO context means a manifest name like "date.foo" does not line up
    // with the composite "menu|date.foo" translation processing matched on.
    // Filtering here would drop keys that were still sent for translation.
    if (PO_MANIFEST_FORMATS.has(formatByPath.get(path) ?? '') || isDocumentPath(path)) {
      out.set(path, keys);
      continue;
    }

    const kept = keys.filter((key) => !ignoreMatcher(key.name));
    if (kept.length > 0) {
      out.set(path, kept);
    }
  }
  return out;
}

/**
 * Returns null when the diff failed (caller should omit the wire field).
 * Returns {} when diff succeeded with no removals.
 */
/**
 * Removals are never filtered by ignoreKeys. Ignoring a key suppresses
 * translation requests for it; it does not make a deletion in the source
 * stop being a fact. Filtering here would leave the backend key active
 * forever, because nothing else tells it the key is gone.
 */
export function getRemovedKeysManifestForFinalize(
  sourceFiles: TranslationFile[],
  config: ProjectConfig,
  verbose: boolean
): Record<string, KeyIdentifier[]> | null {
  const perFile = getRemovedKeysPerFile(sourceFiles, config, verbose);
  if (perFile === null) return null;
  return Object.fromEntries(perFile);
}

/**
 * A missing key is a changed plural variant when its group had any category
 * change in the same file. Two suffix conventions exist: gettext's
 * `__plural_N` and the CLDR category YAML/JSON nests under a base.
 */
function isChangedPluralVariant(
  key: string,
  baseChangedKeys: Set<string>,
  yamlPluralBases: Set<string>
): boolean {
  const gettextBase = key.replace(PLURAL_SUFFIX_REGEX, '');
  if (gettextBase !== key && baseChangedKeys.has(gettextBase)) return true;

  const parsed = splitPluralKey(key);
  return parsed !== null && yamlPluralBases.has(parsed.base);
}

/**
 * Filter missing translations by changed keys, scoped per source file.
 *
 * The scoping is critical: a flat (file-agnostic) match would let a key
 * introduced in file A falsely pull missing translations of the same bare
 * name from unrelated file B. Many repos legitimately use the same
 * top-level key names across files (e.g. each email template has its own
 * `subject` / `body`), so cross-file matching is incorrect.
 *
 * For plural forms, if ANY variant of a base key changed IN THE SAME
 * SOURCE FILE, include ALL variants for the target language. This handles
 * cases where source and target languages have different plural form
 * counts, without leaking across files.
 */
function filterMissing(
  missingByLocale: Record<string, MissingLocaleEntry>,
  changedKeysByFile: Map<string, Set<string>>
): Record<string, MissingLocaleEntry> {
  const filtered: Record<string, MissingLocaleEntry> = {};

  // Pre-compute the base-key set (plural-stripped) per file. Cheap, and
  // keeps the inner loop free of repeated regex work.
  const baseChangedKeysByFile = new Map<string, Set<string>>();
  // The gettext regex above only matches `__plural_N`, so a YAML group
  // (`count.one` / `count.few`) needs its own base set: the CLDR-category
  // bases among the changed keys of that same file.
  const yamlPluralBasesByFile = new Map<string, Set<string>>();
  for (const [filePath, keys] of changedKeysByFile.entries()) {
    baseChangedKeysByFile.set(filePath, extractBaseKeys(keys));
    yamlPluralBasesByFile.set(filePath, yamlPluralGroupBasesFromKeys(keys));
  }

  for (const [localeKey, entry] of Object.entries(missingByLocale)) {
    const changedKeysForThisFile = changedKeysByFile.get(entry.path);
    if (!changedKeysForThisFile) continue;

    const baseChangedKeysForThisFile = baseChangedKeysByFile.get(entry.path) ?? new Set<string>();
    const yamlPluralBasesForThisFile = yamlPluralBasesByFile.get(entry.path) ?? new Set<string>();

    const filteredKeys: Record<string, any> = {};
    let count = 0;

    for (const [key, details] of Object.entries(entry.keys)) {
      if (changedKeysForThisFile.has(key)) {
        filteredKeys[key] = details;
        count++;
      } else if (isChangedPluralVariant(key, baseChangedKeysForThisFile, yamlPluralBasesForThisFile)) {
        filteredKeys[key] = details;
        count++;
      }
    }

    if (count > 0) {
      filtered[localeKey] = {
        ...entry,
        keys: filteredKeys,
        keyCount: count
      };
    }
  }

  return filtered;
}
