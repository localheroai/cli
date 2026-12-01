import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { installFakeApi, useTestEnvironment, type FakeApi } from '../helpers/fake-api.js';
import { translateRunner } from '../helpers/translate-runner.js';

const config = {
  projectId: 'comments',
  sourceLocale: 'en',
  outputLocales: ['sv'],
  translationFiles: { paths: ['config/locales/'] }
};

describe('translate with YAML comments', () => {
  let directory: string;
  let originalCwd: string;
  let restoreEnvironment: () => void;
  let api: FakeApi;

  beforeEach(() => {
    process.exitCode = undefined;
    originalCwd = process.cwd();
    directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'translate-comments-')));
    process.chdir(directory);
    mkdirSync('config/locales', { recursive: true });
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

  it('sends the comments of the keys it translates with the request', async () => {
    writeFileSync('config/locales/en.yml', [
      'en:',
      '  # User list',
      '  users:',
      '    # Page heading',
      '    title: Users',
      '    intro: All users',
      ''
    ].join('\n'));
    writeFileSync('config/locales/sv.yml', 'sv:\n  users:\n    intro: Alla användare\n');

    await translateRunner(config).run();

    const [request] = api.callsTo('/translation_jobs');
    expect(request.body.files[0].comments).toEqual({
      'users.title': { own: 'Page heading', parents: ['User list'] }
    });
  });
});
