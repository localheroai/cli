import { getApiKey } from '../utils/auth.js';
import { apiRequest, getApiHost } from './client.js';
import { readErrorBody } from './error-body.js';
import { getCurrentBranch } from '../utils/git.js';
import type { KeyIdentifier, SkippedDocument, SkippedLanguage } from '../types/index.js';
import type { KeyComments } from '../utils/yaml-comments.js';

// Source file for translation
export interface SourceFile {
  path: string;
  content: string;
  format: string;
  multi_language?: boolean;
  comments?: KeyComments;
}

// Parameters for creating a translation job
export interface CreateTranslationJobParams {
  sourceFiles: SourceFile[];
  targetLocales: string[];
  projectId: string;
  targetPaths?: Record<string, string>;
  jobGroupId?: string;
}

// Translation job response
export interface TranslationJob {
  id: string;
  status: string;
  created_at: string;
  target_languages: string[];
}

// Response from creating translation jobs
export interface TranslationJobsResponse {
  jobs: TranslationJob[];
  totalJobs: number;
  job_group?: {
    id: string;
    short_url: string;
  };
  skipped_languages?: SkippedLanguage[];
  skipped_documents?: SkippedDocument[];
}

/**
 * Create a new translation job
 * @param params Job parameters
 * @returns The created translation jobs
 */
export async function createTranslationJob(params: CreateTranslationJobParams): Promise<TranslationJobsResponse> {
  const apiKey = await getApiKey();
  const branch = await getCurrentBranch();

  const response = await apiRequest(`/api/v1/projects/${params.projectId}/translation_jobs`, {
    method: 'POST',
    body: {
      target_languages: params.targetLocales,
      files: params.sourceFiles.map(file => ({
        path: file.path,
        content: file.content,
        format: file.format,
        ...(file.multi_language && { multi_language: true }),
        ...(file.comments && { comments: file.comments }),
        target_paths: params.targetPaths
      })),
      ...(branch && { branch }),
      ...(params.jobGroupId && { job_group_id: params.jobGroupId })
    },
    apiKey
  });

  if (!response || !Array.isArray(response.jobs)) {
    throw new Error('Invalid translation job response: missing jobs array');
  }

  return {
    jobs: response.jobs,
    totalJobs: response.jobs.length,
    ...(response.job_group && { job_group: response.job_group }),
    ...(response.skipped_languages && { skipped_languages: response.skipped_languages }),
    ...(response.skipped_documents && { skipped_documents: response.skipped_documents })
  };
}

// Job status response
export interface JobStatus {
  id: string;
  status: string;
  created_at: string;
  completed_at?: string;
  target_languages: string[];
  files: Array<{
    path: string;
    format: string;
  }>;
  translations?: Record<string, any>; // Included when includeTranslations is true
}

/**
 * Check the status of a translation job
 * @param jobId The ID of the job to check
 * @param includeTranslations Whether to include translations in the response
 * @returns The job status
 */
export async function checkJobStatus(
  jobId: string,
  includeTranslations = false
): Promise<JobStatus> {
  const apiKey = await getApiKey();
  const endpoint = `/api/v1/translation_jobs/${jobId}${includeTranslations ? '?include_translations=true' : ''}`;
  return apiRequest(endpoint, { apiKey });
}

// Translation response
export interface TranslationsResponse {
  translations: Record<string, any>;
}

/**
 * Get translations for a completed job
 * @param jobId The ID of the job
 * @returns The translations
 */
export async function getTranslations(jobId: string): Promise<TranslationsResponse> {
  const apiKey = await getApiKey();
  return apiRequest(`/api/v1/translation_jobs/${jobId}/translations`, { apiKey });
}

// Parameters for getting updates
export interface GetUpdatesParams {
  since: string;
  page?: number;
  branch?: string;
}

// Translation update
export interface TranslationUpdate {
  id: string;
  key: string;
  locale: string;
  value: string;
  updated_at: string;
}

// Updates response
export interface UpdatesResponse {
  updates: TranslationUpdate[];
  meta: {
    page: number;
    total_pages: number;
    total_count: number;
  };
}

/**
 * Get translation updates for a project
 * @param projectId The ID of the project
 * @param params Parameters for the request
 * @returns The updates
 */
export async function getUpdates(
  projectId: string,
  { since, page = 1, branch }: GetUpdatesParams
): Promise<UpdatesResponse> {
  const apiKey = await getApiKey();

  if (!since) {
    throw new Error('Missing required parameter: since (ISO 8601 timestamp)');
  }

  const queryParams = new URLSearchParams({
    since,
    page: page.toString()
  });

  if (branch) {
    queryParams.set('branch', branch);
  }

  return apiRequest(`/api/v1/projects/${projectId}/updates?${queryParams}`, { apiKey });
}

export interface FinalizeParams {
  projectId: string;
  jobGroupId: string;
  prKeyManifest: Record<string, KeyIdentifier[]>;
  // null/undefined => omitted from the wire (diff failed).
  // {} => no removals this push.
  // populated => removals to reconcile.
  removedKeyManifest?: Record<string, KeyIdentifier[]> | null;
  commitSha?: string;
  branch?: string;
}

export class FinalizeError extends Error {
  readonly code?: string;

  constructor(status: number, code?: string) {
    super(`Finalize failed with status ${status}`);
    this.name = 'FinalizeError';
    this.code = code;
  }
}

export async function finalizeTranslationJobs(params: FinalizeParams): Promise<void> {
  const apiKey = await getApiKey();
  const apiHost = getApiHost();

  const body: Record<string, unknown> = {
    job_group_id: params.jobGroupId,
    pr_key_manifest: params.prKeyManifest,
    commit_sha: params.commitSha || null,
    ...(params.branch && { branch: params.branch })
  };

  if (params.removedKeyManifest !== undefined && params.removedKeyManifest !== null) {
    body.removed_key_manifest = params.removedKeyManifest;
  }

  const response = await fetch(`${apiHost}/api/v1/projects/${params.projectId}/translation_jobs/finalize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    throw new FinalizeError(response.status, (await readErrorBody(response))?.code);
  }
}