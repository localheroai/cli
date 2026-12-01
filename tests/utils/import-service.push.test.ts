import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';

interface MockTranslationPayload {
  language: string;
  format: string;
  filename: string;
  content: string;
  multi_language?: boolean;
}

interface MockBulkUpdateArgs {
  projectId: string;
  translations: MockTranslationPayload[];
  includePrunable?: boolean;
}

describe('pushTranslations with ignoreMatcher', () => {
  let tmp: string;
  let mockBulkUpdate: jest.Mock;
  let mockCreateImport: jest.Mock;
  let mockCheckStatus: jest.Mock;

  beforeEach(async () => {
    jest.resetModules();
    jest.clearAllMocks();

    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pushtest-'));

    mockBulkUpdate = jest.fn();
    mockCreateImport = jest.fn();
    mockCheckStatus = jest.fn();

    await jest.unstable_mockModule('../../src/api/imports.js', () => ({
      bulkUpdateTranslations: mockBulkUpdate,
      createImport: mockCreateImport,
      checkImportStatus: mockCheckStatus
    }));

    await jest.unstable_mockModule('../../src/utils/git-changes.js', () => ({
      filterFilesByGitChanges: jest.fn().mockReturnValue(null)
    }));
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('filters matched keys from uploaded source content and populates ignoreSummary', async () => {
    mockBulkUpdate.mockResolvedValue({
      import: {
        status: 'completed',
        id: 'test-import',
        statistics: { created_translations: 0, updated_translations: 0 }
      }
    });

    await fs.writeFile(
      path.join(tmp, 'en.yml'),
      'en:\n  navigation:\n    home: "Home"\n  activerecord:\n    errors:\n      foo: "bar"\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(tmp, 'sv.yml'),
      'sv:\n  navigation:\n    home: "Hem"\n',
      'utf8'
    );

    const { importService, resetPoWarning } = await import('../../src/utils/import-service.js');
    const { createIgnoreMatcher } = await import('../../src/utils/ignore-keys.js');
    resetPoWarning();

    const matcher = createIgnoreMatcher(['activerecord.errors.*']);
    const result = await importService.pushTranslations(
      {
        schemaVersion: '1.0',
        projectId: 'test',
        sourceLocale: 'en',
        outputLocales: ['sv'],
        translationFiles: { paths: ['.'], ignoreKeys: ['activerecord.errors.*'] },
        lastSyncedAt: null
      },
      tmp,
      { force: true, ignoreMatcher: matcher }
    );

    expect(result.ignoreSummary).toBeDefined();
    expect(result.ignoreSummary?.totalKeysIgnored).toBe(1);

    expect(mockBulkUpdate).toHaveBeenCalledTimes(1);
    const call = mockBulkUpdate.mock.calls[0]?.[0] as MockBulkUpdateArgs;
    expect(call).toBeDefined();
    const sourceRecord = call.translations.find((t) => t.language === 'en');
    expect(sourceRecord).toBeDefined();
    const decoded = Buffer.from(sourceRecord!.content, 'base64').toString();
    expect(decoded).not.toMatch(/foo:\s*"bar"/);
    expect(decoded).toContain('navigation');
    expect(decoded).toContain('home: "Home"');
  });

  const config = {
    schemaVersion: '1.0',
    projectId: 'test',
    sourceLocale: 'en',
    outputLocales: ['sv'],
    translationFiles: { paths: ['.'] },
    lastSyncedAt: null
  };

  type CommentsCall = { translations: Array<MockTranslationPayload & { comments?: unknown }> };

  it('sends the comments of a source YAML file, read before ignored keys are removed', async () => {
    mockBulkUpdate.mockResolvedValue({ import: { status: 'completed', id: 'test-import', statistics: {} } });
    await fs.writeFile(
      path.join(tmp, 'en.yml'),
      'en:\n  # Internal note\n  secret: S\n  # Page heading\n  title: Users\n  plain: Plain\n',
      'utf8'
    );
    await fs.writeFile(path.join(tmp, 'sv.yml'), 'sv:\n  # Rubrik\n  title: Användare\n', 'utf8');

    const { importService } = await import('../../src/utils/import-service.js');
    const { createIgnoreMatcher } = await import('../../src/utils/ignore-keys.js');
    await importService.pushTranslations(config, tmp, { force: true, ignoreMatcher: createIgnoreMatcher(['secret']) });

    const call = mockBulkUpdate.mock.calls[0]?.[0] as CommentsCall;
    const source = call.translations.find((t) => t.language === 'en');
    const target = call.translations.find((t) => t.language === 'sv');
    expect(source?.comments).toEqual({ title: { own: 'Page heading', parents: [] } });
    expect(target).not.toHaveProperty('comments');
  });

  it('sends an empty map for a source YAML file without comments, and none for JSON', async () => {
    mockBulkUpdate.mockResolvedValue({ import: { status: 'completed', id: 'test-import', statistics: {} } });
    await fs.writeFile(path.join(tmp, 'en.yml'), 'en:\n  title: Users\n', 'utf8');
    await fs.writeFile(path.join(tmp, 'en.json'), '{"en": {"title": "Users"}}', 'utf8');

    const { importService } = await import('../../src/utils/import-service.js');
    await importService.pushTranslations(config, tmp, { force: true, ignoreMatcher: () => false });

    const call = mockBulkUpdate.mock.calls[0]?.[0] as CommentsCall;
    expect(call.translations.find((t) => t.filename === 'en.yml')?.comments).toEqual({});
    expect(call.translations.find((t) => t.filename === 'en.json')).not.toHaveProperty('comments');
  });

  it('sends the comments of a source YAML file on the first import', async () => {
    mockCreateImport.mockResolvedValue({ import: { status: 'completed', id: 'test-import', statistics: {} } });
    await fs.writeFile(path.join(tmp, 'en.yml'), 'en:\n  # Page heading\n  title: Users\n', 'utf8');

    const { importService } = await import('../../src/utils/import-service.js');
    await importService.importTranslations(config, tmp);

    const call = mockCreateImport.mock.calls[0]?.[0] as CommentsCall;
    expect(call.translations.find((t) => t.language === 'en')?.comments).toEqual({ title: { own: 'Page heading', parents: [] } });
  });

  it('sends no comments for a source YAML file it can\'t read', async () => {
    mockBulkUpdate.mockResolvedValue({ import: { status: 'completed', id: 'test-import', statistics: {} } });
    await fs.writeFile(path.join(tmp, 'en.yml'), 'en:\n  # Title\n  a: "x"#c\n', 'utf8');

    const { importService } = await import('../../src/utils/import-service.js');
    await importService.pushTranslations(config, tmp, { force: true, ignoreMatcher: () => false });

    const call = mockBulkUpdate.mock.calls[0]?.[0] as CommentsCall;
    expect(call.translations.find((t) => t.filename === 'en.yml')).not.toHaveProperty('comments');
  });
});
