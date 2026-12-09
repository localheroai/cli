import { execFileSync } from 'child_process';
import { TRANSLATE_COMMIT_SUBJECT } from './github.js';

export interface FileCommit {
  commit: string;
  isTranslate: boolean;
}

/**
 * The commits since `mergeBase` that changed the file, newest first, each
 * marked when it is one of our translate commits.
 */
export function commitsChanging(filePath: string, mergeBase: string): FileCommit[] {
  const log = execFileSync('git', ['log', '--format=%H%x00%s', `${mergeBase}..HEAD`, '--', filePath], {
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'ignore']
  });
  return log.split('\n')
    .filter(line => line !== '')
    .map(line => line.split('\0'))
    .map(([commit, subject]) => ({ commit, isTranslate: subject === TRANSLATE_COMMIT_SUBJECT }));
}

/**
 * Our translate commits since `mergeBase` that wrote the file, newest first.
 */
export function translateCommits(filePath: string, mergeBase: string): string[] {
  return commitsChanging(filePath, mergeBase).filter(({ isTranslate }) => isTranslate).map(({ commit }) => commit);
}
