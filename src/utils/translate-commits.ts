import { execFileSync } from 'child_process';
import { TRANSLATE_COMMIT_SUBJECT } from './github.js';

/**
 * Our translate commits since `mergeBase` that wrote the file, newest first.
 */
export function translateCommits(filePath: string, mergeBase: string): string[] {
  const log = execFileSync('git', ['log', '--format=%H%x00%s', `${mergeBase}..HEAD`, '--', filePath], {
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'ignore']
  });
  return log.split('\n')
    .map(line => line.split('\0'))
    .filter(([, subject]) => subject === TRANSLATE_COMMIT_SUBJECT)
    .map(([commit]) => commit);
}
