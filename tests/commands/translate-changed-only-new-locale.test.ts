import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { execSync } from 'child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  decodeContent,
  installFakeApi,
  useTestEnvironment,
  translatedText,
  type FakeApi
} from '../helpers/fake-api.js';
import { translateRunner } from '../helpers/translate-runner.js';

jest.setTimeout(30000);

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/documents');

const ENGLISH_ARTICLES = [
  'articles/en/README.md',
  'articles/en/draft-checklist.md',
  'articles/en/en.md',
  'articles/en/export-reports.md',
  'articles/en/notes-en.md',
  'articles/en/sub/nested-guide.md'
];

const baseConfig = {
  projectId: 'help-center',
  sourceLocale: 'en',
  outputLocales: ['sv'],
  translationFiles: { paths: ['categories/', 'articles/'], pattern: '**/*.{yml,md}' }
};
const branchConfig = { ...baseConfig, outputLocales: ['sv', 'nb'] };

function git(command: string): void {
  execSync(`git -c user.email=t@t -c user.name=t -c commit.gpgsign=false ${command}`, { stdio: 'pipe' });
}

function commitAll(message: string): void {
  git('add -A');
  git(`commit -qm "${message}"`);
}

function write(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function writeConfig(config: object): void {
  write('localhero.json', `${JSON.stringify(config, null, 2)}\n`);
}

describe('translate --changed-only on a branch that adds a language', () => {
  let directory: string;
  let originalCwd: string;
  let restoreEnvironment: () => void;
  let api: FakeApi;

  const jobRequests = () => api.callsTo('/translation_jobs');
  const requestFor = (sourcePath: string) => jobRequests().find(call => call.body.files[0].path === sourcePath);

  function startBranch(baseFiles: () => void): void {
    baseFiles();
    commitAll('base');
    git('checkout -q -b feature/norwegian');
  }

  beforeEach(() => {
    process.exitCode = undefined;
    originalCwd = process.cwd();
    directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'changed-only-new-locale-')));
    cpSync(fixtures, directory, { recursive: true });
    process.chdir(directory);
    execSync('git init -q -b main', { stdio: 'pipe' });
    write('categories/sv/topics.yml', 'sv:\n  topics:\n    billing: Fakturering\n    reports: Rapporter\n');

    restoreEnvironment = useTestEnvironment();
    api = installFakeApi();
    jest.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
  });

  afterEach(() => {
    api.restore();
    restoreEnvironment();
    jest.restoreAllMocks();
    process.chdir(originalCwd);
    rmSync(directory, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  it('sends every key and article missing in the added language, and nothing for the others', async () => {
    startBranch(() => writeConfig(baseConfig));
    writeConfig(branchConfig);
    commitAll('add Norwegian');
    const runner = translateRunner(branchConfig);

    await runner.run({ changedOnly: true });

    const sent = jobRequests().map(call => call.body.files[0].path).sort();
    expect(sent).toEqual(['categories/en/topics.yml', ...ENGLISH_ARTICLES].sort());
    expect(jobRequests().every(call => JSON.stringify(call.body.target_languages) === '["nb"]')).toBe(true);
    expect(Object.keys(decodeContent(requestFor('categories/en/topics.yml')!.body.files[0]).keys).sort())
      .toEqual(['topics.billing', 'topics.reports']);
    expect(readFileSync('articles/nb/en.md', 'utf-8')).toBe(translatedText(readFileSync('articles/en/en.md', 'utf-8'), 'nb'));
    expect(runner.output()).toContain('New language on this branch: nb. Translating everything missing in it.');
    expect(api.callsTo('/translation_jobs/finalize')[0].body).toMatchObject({ pr_key_manifest: {}, removed_key_manifest: {} });
  });

  it('sends the whole added language next to only the changed keys of the others', async () => {
    startBranch(() => writeConfig(baseConfig));
    writeConfig(branchConfig);
    write('categories/en/topics.yml', 'en:\n  topics:\n    billing: Billing\n    reports: Reports\n    teams: Teams\n');
    commitAll('add Norwegian and a key');
    const runner = translateRunner(branchConfig);

    await runner.run({ changedOnly: true, verbose: true });

    expect(runner.output()).toContain('sv: 1 keys in 1 files');
    expect(runner.output()).toContain('nb: 9 keys in 7 files');
    expect(requestFor('articles/en/en.md')?.body.target_languages).toEqual(['nb']);
  });

  it('sends nothing more once the added language is translated on the branch', async () => {
    startBranch(() => writeConfig(baseConfig));
    writeConfig(branchConfig);
    commitAll('add Norwegian');
    await translateRunner(branchConfig).run({ changedOnly: true });
    commitAll('Update translations');
    api.calls.length = 0;
    const runner = translateRunner(branchConfig);

    await runner.run({ changedOnly: true });

    expect(jobRequests()).toEqual([]);
    expect(runner.output()).toContain('No changed keys need translation');
    expect(runner.output()).not.toContain('New language on this branch');
  });

  it('sends a hand edit of the added language for review, not the values Localhero wrote', async () => {
    startBranch(() => writeConfig(baseConfig));
    writeConfig(branchConfig);
    commitAll('add Norwegian');
    await translateRunner(branchConfig).run({ changedOnly: true });
    commitAll('Update translations');
    write('categories/nb/topics.yml', readFileSync('categories/nb/topics.yml', 'utf-8').replace('billing: Billing', 'billing: Fakturering'));
    write('articles/nb/en.md', '# Engelsk\n');
    commitAll('fix Norwegian by hand');
    api.calls.length = 0;

    await translateRunner(branchConfig).run({ changedOnly: true });

    const imported = api.callsTo('/pull_request_imports').flatMap(call => call.body.files);
    expect(imported.map((file: any) => [file.path, file.changes.map((change: any) => change.key)])).toEqual([
      ['categories/nb/topics.yml', ['topics.billing']],
      ['articles/nb/en.md', ['en.md']]
    ]);
  });

  it('sends a hand edit that restores an earlier translation of the added language', async () => {
    startBranch(() => writeConfig(baseConfig));
    writeConfig(branchConfig);
    commitAll('add Norwegian');
    await translateRunner(branchConfig).run({ changedOnly: true });
    commitAll('Update translations');
    const first = readFileSync('articles/nb/en.md', 'utf-8');
    write('articles/nb/en.md', '# Second translation\n');
    commitAll('Update translations');
    write('articles/nb/en.md', first);
    commitAll('restore the first translation');
    api.calls.length = 0;

    await translateRunner(branchConfig).run({ changedOnly: true });

    const imported = api.callsTo('/pull_request_imports').flatMap(call => call.body.files);
    expect(imported.map((file: any) => file.path)).toEqual(['articles/nb/en.md']);
  });

  it('sends a hand edit undone back to the Localhero translation, so the review drops the edit', async () => {
    startBranch(() => writeConfig(baseConfig));
    writeConfig(branchConfig);
    commitAll('add Norwegian');
    await translateRunner(branchConfig).run({ changedOnly: true });
    commitAll('Update translations');
    const filled = readFileSync('categories/nb/topics.yml', 'utf-8');
    write('categories/nb/topics.yml', filled.replace('billing: Billing', 'billing: Fakturering'));
    commitAll('fix Norwegian by hand');
    write('categories/nb/topics.yml', filled);
    commitAll('undo the hand edit');
    api.calls.length = 0;

    await translateRunner(branchConfig).run({ changedOnly: true });

    const imported = api.callsTo('/pull_request_imports').flatMap(call => call.body.files);
    expect(imported.map((file: any) => [file.path, file.changes.map((change: any) => [change.key, change.value])]))
      .toEqual([['categories/nb/topics.yml', [['topics.billing', 'Billing']]]]);
  });

  it('keeps reviewing other languages when Localhero filled more values than the review limit', async () => {
    const keys = Array.from({ length: 1001 }, (_, i) => `    key${i}: Value ${i}`).join('\n');
    startBranch(() => {
      writeConfig(baseConfig);
      write('categories/en/many.yml', `en:\n  many:\n${keys}\n`);
      write('categories/sv/many.yml', `sv:\n  many:\n${keys}\n`);
    });
    writeConfig(branchConfig);
    commitAll('add Norwegian');
    await translateRunner(branchConfig).run({ changedOnly: true });
    commitAll('Update translations');
    write('categories/sv/topics.yml', 'sv:\n  topics:\n    billing: Fakturor\n    reports: Rapporter\n');
    commitAll('fix Swedish by hand');
    api.calls.length = 0;
    const runner = translateRunner(branchConfig);

    await runner.run({ changedOnly: true });

    expect(runner.output()).not.toContain('Skipping translation ingestion');
    const imported = api.callsTo('/pull_request_imports').flatMap(call => call.body.files);
    expect(imported.map((file: any) => file.path)).toEqual(['categories/sv/topics.yml']);
  });

  it.each([
    ['is not committed on the base branch', () => undefined],
    ['cannot be parsed on the base branch', () => write('localhero.json', '{ "outputLocales": [')]
  ])('filters the added language like the others when localhero.json %s', async (_case, baseFiles) => {
    startBranch(baseFiles);
    writeConfig(branchConfig);
    commitAll('add Norwegian');
    const runner = translateRunner(branchConfig);

    await runner.run({ changedOnly: true, verbose: true });

    expect(jobRequests()).toEqual([]);
    expect(runner.output()).toContain('No changed keys need translation');
    expect(runner.output()).toContain('Could not read the languages in localhero.json on the base branch');
  });
});
