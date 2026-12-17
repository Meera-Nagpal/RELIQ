/* ============================================================
   RELIQ — REST API-Backed Storage Repository Implementation
   
   Implements StorageRepository over the RELIQ backend REST APIs.
   Authoritative source of truth is SQLite (data/reliq.db).
   
   Features:
   - Zero hard-coded hostnames (uses relative /api/...)
   - Standardized error transformation via ApiClient
   - Complete domain type mapping (Project, Dataset, TestCase, ModelVersion,
     RegressionSettings, EvaluationRun, TestCaseResult)
   - Zero client-side API key leakage
   - Authoritative backend case_count & settings handling
   ============================================================ */

import {
  Dataset,
  DatasetImportRequest,
  DatasetPreviewResult,
  EvaluationRun,
  ModelVersion,
  Project,
  RegressionSettings,
  TestCase,
  TestCaseResult,
} from '../domain/types';
import { apiClient, ApiClient, ApiError } from './apiClient';
import { StorageRepository } from './repository';

const STORAGE_KEYS = {
  ACTIVE_PROJECT_ID: 'reliq_active_project_id_v2',
  PRIVACY_STORE_RAW_OUTPUTS: 'reliq_privacy_store_raw_outputs',
};

export const DEFAULT_REGRESSION_SETTINGS: RegressionSettings = {
  minAccuracyPercent: 95.0,
  maxAccuracyDegradationPercent: 2.0,
  maxLatencyIncreasePercent: 20.0,
  maxFailureRatePercent: 5.0,
  minEvaluationCoveragePercent: 80.0,
  minimumEvaluatedCases: 100,
};

// ── Mapping Helpers ──────────────────────────────────────────

function mapBackendTestCase(tc: any): TestCase {
  let evaluatorConfig = undefined;
  if (tc.evaluator_config) {
    try {
      evaluatorConfig = typeof tc.evaluator_config === 'string'
        ? JSON.parse(tc.evaluator_config)
        : tc.evaluator_config;
    } catch {}
  } else if (tc.evaluatorConfig) {
    evaluatorConfig = tc.evaluatorConfig;
  }

  let tags: string[] = [];
  if (tc.tags) {
    try {
      tags = typeof tc.tags === 'string' ? JSON.parse(tc.tags) : tc.tags;
    } catch {}
  }

  let metadata = undefined;
  if (tc.metadata) {
    try {
      metadata = typeof tc.metadata === 'string' ? JSON.parse(tc.metadata) : tc.metadata;
    } catch {}
  }

  return {
    id: tc.id,
    caseKey: tc.case_key || tc.caseKey || tc.id,
    sourceRecordNumber: typeof tc.source_record_number === 'number' ? tc.source_record_number : tc.sourceRecordNumber,
    name: tc.name,
    category: tc.category,
    input: tc.input,
    expectedOutput: tc.expected_behavior ?? tc.expected_output ?? tc.expectedOutput ?? '',
    context: tc.context || undefined,
    evaluatorType: tc.evaluator_type || tc.evaluatorType || 'normalized_text',
    evaluatorConfig,
    tags: Array.isArray(tags) ? tags : [],
    severity: tc.severity || 'medium',
    metadata,
    createdAt: tc.created_at || tc.createdAt || new Date().toISOString(),
  };
}

function mapBackendDataset(d: any, cases: TestCase[] = []): Dataset {
  const sourceType = (d.source_type || d.sourceType || (d.id === 'ds-checkout-golden' || d.id === 'ds-benchmark-100' ? 'builtin' : 'upload')) as any;
  const isImmutable = Boolean(d.is_immutable ?? d.isImmutable ?? sourceType === 'builtin');
  return {
    id: d.id,
    projectId: d.project_id || d.projectId,
    name: d.name,
    description: d.description || '',
    cases,
    caseCount: typeof d.case_count === 'number' ? d.case_count : typeof d.caseCount === 'number' ? d.caseCount : cases.length,
    sourceType,
    version: d.version || '1.0.0',
    status: (d.status || 'active') as any,
    sourceFilename: d.source_filename || d.sourceFilename || undefined,
    contentHash: d.content_hash || d.contentHash || undefined,
    isImmutable,
    createdAt: d.created_at || d.createdAt || new Date().toISOString(),
    updatedAt: d.updated_at || d.updatedAt || new Date().toISOString(),
  };
}

function mapBackendVersion(v: any): ModelVersion {
  return {
    id: v.id,
    name: v.display_name || v.displayName || v.model,
    provider: v.provider,
    modelIdentifier: v.model || v.modelIdentifier,
    promptVersion: v.prompt_version || v.promptVersion || '1.0',
    systemPrompt: v.system_prompt || v.systemPrompt || '',
    temperature: typeof v.temperature === 'number' ? v.temperature : 0.2,
    maxTokens: typeof v.max_tokens === 'number' ? v.max_tokens : typeof v.maxTokens === 'number' ? v.maxTokens : 2048,
    reasoningEffort: v.reasoning_effort || v.reasoningEffort || undefined,
    createdAt: v.created_at || v.createdAt || new Date().toISOString(),
  };
}

function mapBackendSettings(s: any): RegressionSettings {
  if (!s) return { ...DEFAULT_REGRESSION_SETTINGS };
  return {
    minAccuracyPercent: s.minAccuracy ?? s.min_accuracy ?? DEFAULT_REGRESSION_SETTINGS.minAccuracyPercent,
    maxAccuracyDegradationPercent: s.maxDegradation ?? s.max_degradation ?? DEFAULT_REGRESSION_SETTINGS.maxAccuracyDegradationPercent,
    maxLatencyIncreasePercent: s.latencyTolerance ?? s.latency_tolerance ?? DEFAULT_REGRESSION_SETTINGS.maxLatencyIncreasePercent,
    maxFailureRatePercent: s.maxFailureRate ?? s.max_failure_rate ?? DEFAULT_REGRESSION_SETTINGS.maxFailureRatePercent,
    minEvaluationCoveragePercent: s.minCoverage ?? s.min_coverage ?? DEFAULT_REGRESSION_SETTINGS.minEvaluationCoveragePercent,
    minimumEvaluatedCases: s.minEvaluatedCases ?? s.min_evaluated_cases ?? DEFAULT_REGRESSION_SETTINGS.minimumEvaluatedCases,
  };
}

export class ApiRepository implements StorageRepository {
  private client: ApiClient;
  private casesCache = new Map<string, TestCase[]>();
  private settingsCache = new Map<string, RegressionSettings>();

  constructor(client: ApiClient = apiClient) {
    this.client = client;
  }

  getClient(): ApiClient {
    return this.client;
  }

  // ── Projects ──────────────────────────────────────────────
  async getProjects(): Promise<Project[]> {
    const res = await this.client.get<{ projects: any[] }>('/api/projects');
    const rawProjects = Array.isArray(res?.projects) ? res.projects : [];

    return rawProjects.map((p) => {
      let settings = this.settingsCache.get(p.id);
      if (!settings) {
        if (p.settings || p.regression_settings) {
          settings = mapBackendSettings(p.settings || p.regression_settings);
          this.settingsCache.set(p.id, settings);
        } else {
          settings = { ...DEFAULT_REGRESSION_SETTINGS };
        }
      }

      return {
        id: p.id,
        name: p.name,
        description: p.description || '',
        defaultDatasetId: p.default_dataset_id || undefined,
        baselineVersionId: p.baseline_version_id || 'ver-v1-4',
        candidateVersionId: p.candidate_version_id || 'ver-v1-5',
        regressionSettings: settings,
        createdAt: p.created_at || p.createdAt || new Date().toISOString(),
        updatedAt: p.updated_at || p.updatedAt || new Date().toISOString(),
      };
    });
  }

  async getProjectById(id: string): Promise<Project | null> {
    try {
      const res = await this.client.get<any>(`/api/projects/${encodeURIComponent(id)}`);
      const p = res?.project || res;
      if (!p || !p.id) return null;

      let settings: RegressionSettings = { ...DEFAULT_REGRESSION_SETTINGS };
      try {
        const sRes = await this.client.get<any>(`/api/projects/${encodeURIComponent(p.id)}/settings`);
        if (sRes) {
          settings = mapBackendSettings(sRes);
        }
      } catch {}

      return {
        id: p.id,
        name: p.name,
        description: p.description || '',
        defaultDatasetId: p.default_dataset_id || undefined,
        baselineVersionId: p.baseline_version_id || 'ver-v1-4',
        candidateVersionId: p.candidate_version_id || 'ver-v1-5',
        regressionSettings: settings,
        createdAt: p.created_at || p.createdAt || new Date().toISOString(),
        updatedAt: p.updated_at || p.updatedAt || new Date().toISOString(),
      };
    } catch (err: any) {
      if (err instanceof ApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  async saveProject(project: Project): Promise<void> {
    let exists = false;
    try {
      await this.client.put(`/api/projects/${encodeURIComponent(project.id)}`, {
        name: project.name,
        description: project.description,
        defaultDatasetId: project.defaultDatasetId,
        baselineVersionId: project.baselineVersionId,
        candidateVersionId: project.candidateVersionId,
      });
      exists = true;
    } catch (err: any) {
      if (err instanceof ApiError && err.status === 404) {
        exists = false;
      } else {
        throw err;
      }
    }

    if (!exists) {
      await this.client.post('/api/projects', {
        id: project.id,
        name: project.name,
        description: project.description,
        defaultDatasetId: project.defaultDatasetId,
        baselineVersionId: project.baselineVersionId,
        candidateVersionId: project.candidateVersionId,
      });
    }

    if (project.regressionSettings) {
      await this.saveProjectSettings(project.id, project.regressionSettings);
    }
  }

  async deleteProject(id: string): Promise<void> {
    await this.client.delete(`/api/projects/${encodeURIComponent(id)}`);
  }

  // ── Datasets ──────────────────────────────────────────────
  async getDatasets(projectId?: string, options?: { includeCases?: boolean }): Promise<Dataset[]> {
    const includeCases = options?.includeCases ?? true;
    const params = projectId ? { projectId } : undefined;
    const res = await this.client.get<{ datasets: any[] }>('/api/datasets', params);
    const rawDatasets = Array.isArray(res?.datasets) ? res.datasets : [];

    if (!includeCases) {
      return rawDatasets.map((d) => {
        const cached = this.casesCache.get(d.id);
        return mapBackendDataset(d, cached || []);
      });
    }

    const mapped = await Promise.all(
      rawDatasets.map(async (d) => {
        let cases = this.casesCache.get(d.id);
        if ((!cases || cases.length === 0) && Array.isArray(d.cases) && d.cases.length > 0) {
          const mappedCases = d.cases.map(mapBackendTestCase);
          cases = mappedCases;
          this.casesCache.set(d.id, mappedCases);
        }
        if ((!cases || cases.length === 0) && (d.case_count > 0 || d.caseCount > 0)) {
          try {
            const caseRes = await this.client.get<{ cases: any[] }>(`/api/datasets/${encodeURIComponent(d.id)}/cases`);
            if (Array.isArray(caseRes?.cases) && caseRes.cases.length > 0) {
              const fetchedCases = caseRes.cases.map(mapBackendTestCase);
              cases = fetchedCases;
              this.casesCache.set(d.id, fetchedCases);
            }
          } catch {}
        }
        return mapBackendDataset(d, cases || []);
      })
    );

    return mapped;
  }

  async getDatasetById(id: string): Promise<Dataset | null> {
    try {
      const res = await this.client.get<any>(`/api/datasets/${encodeURIComponent(id)}`);
      const d = res?.dataset || res;
      if (!d || !d.id) return null;

      let cases: TestCase[] = this.casesCache.get(id) || [];
      if (cases.length === 0) {
        try {
          const caseRes = await this.client.get<{ cases: any[] }>(`/api/datasets/${encodeURIComponent(id)}/cases`);
          if (Array.isArray(caseRes?.cases)) {
            cases = caseRes.cases.map(mapBackendTestCase);
            this.casesCache.set(id, cases);
          }
        } catch {}
      }

      return mapBackendDataset(d, cases);
    } catch (err: any) {
      if (err instanceof ApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  async saveDataset(dataset: Dataset): Promise<void> {
    let exists = false;
    try {
      await this.client.put(`/api/datasets/${encodeURIComponent(dataset.id)}`, {
        name: dataset.name,
        description: dataset.description,
        version: dataset.version,
        status: dataset.status,
      });
      exists = true;
    } catch (err: any) {
      if (err instanceof ApiError && err.status === 404) {
        exists = false;
      } else {
        throw err;
      }
    }

    if (!exists) {
      await this.client.post('/api/datasets', {
        id: dataset.id,
        projectId: dataset.projectId,
        name: dataset.name,
        description: dataset.description,
        sourceType: dataset.sourceType || 'upload',
        version: dataset.version || '1.0.0',
        status: dataset.status || 'active',
        sourceFilename: dataset.sourceFilename,
      });
    }

    // Synchronize test cases if provided
    if (Array.isArray(dataset.cases)) {
      let existingCases: TestCase[] = [];
      try {
        const existingRes = await this.client.get<{ cases: any[] }>(
          `/api/datasets/${encodeURIComponent(dataset.id)}/cases`
        );
        if (Array.isArray(existingRes?.cases)) {
          existingCases = existingRes.cases.map(mapBackendTestCase);
        }
      } catch {}

      const existingMap = new Map<string, TestCase>(existingCases.map((c) => [c.id, c]));
      const newMap = new Map<string, TestCase>(dataset.cases.map((c) => [c.id, c]));

      // 1. Delete removed cases
      for (const [id] of existingMap) {
        if (!newMap.has(id)) {
          try {
            await this.client.delete(
              `/api/datasets/${encodeURIComponent(dataset.id)}/cases/${encodeURIComponent(id)}`
            );
          } catch {}
        }
      }

      // 2. Insert or update cases
      for (const [id, tc] of newMap) {
        if (existingMap.has(id)) {
          await this.client.put(
            `/api/datasets/${encodeURIComponent(dataset.id)}/cases/${encodeURIComponent(id)}`,
            {
              caseKey: tc.caseKey,
              name: tc.name,
              category: tc.category,
              input: tc.input,
              expectedOutput: tc.expectedOutput,
              context: tc.context,
              evaluatorType: tc.evaluatorType,
              evaluatorConfig: tc.evaluatorConfig,
              severity: tc.severity,
              tags: tc.tags,
              metadata: tc.metadata,
            }
          );
        } else {
          await this.client.post(
            `/api/datasets/${encodeURIComponent(dataset.id)}/cases`,
            {
              id: tc.id,
              caseKey: tc.caseKey,
              sourceRecordNumber: tc.sourceRecordNumber,
              name: tc.name,
              category: tc.category,
              input: tc.input,
              expectedOutput: tc.expectedOutput,
              context: tc.context,
              evaluatorType: tc.evaluatorType,
              evaluatorConfig: tc.evaluatorConfig,
              severity: tc.severity,
              tags: tc.tags,
              metadata: tc.metadata,
            }
          );
        }
      }
    }
  }

  async previewDatasetImport(options: {
    rawContent: string;
    filename?: string;
    format?: string;
    fieldMapping?: any;
    defaultCategory?: string;
    defaultEvaluatorType?: string;
    defaultSeverity?: string;
    selectedEvaluators?: string[];
  }): Promise<DatasetPreviewResult> {
    return await this.client.post<DatasetPreviewResult>('/api/datasets/preview', options);
  }

  async importDataset(request: DatasetImportRequest): Promise<{
    dataset: Dataset;
    preview: DatasetPreviewResult;
  }> {
    const res = await this.client.post<any>('/api/datasets/import', request);
    const d = res?.dataset || res;
    const cases = Array.isArray(d?.cases) ? d.cases.map(mapBackendTestCase) : [];
    if (d?.id && cases.length > 0) {
      this.casesCache.set(d.id, cases);
    }
    return {
      dataset: mapBackendDataset(d, cases),
      preview: res?.preview,
    };
  }

  async getDatasetTemplate(format: 'json' | 'jsonl' | 'csv'): Promise<{
    format: string;
    filename: string;
    content: string;
  }> {
    return await this.client.get<{ format: string; filename: string; content: string }>(
      `/api/datasets/templates/${encodeURIComponent(format)}`
    );
  }

  async deleteDataset(id: string): Promise<void> {
    this.casesCache.delete(id);
    await this.client.delete(`/api/datasets/${encodeURIComponent(id)}`);
  }

  // ── Test Cases ────────────────────────────────────────────
  async getTestCases(datasetId: string): Promise<TestCase[]> {
    const cached = this.casesCache.get(datasetId);
    if (cached && cached.length > 0) return cached;
    const res = await this.client.get<{ cases: any[] }>(`/api/datasets/${encodeURIComponent(datasetId)}/cases`);
    const mapped = Array.isArray(res?.cases) ? res.cases.map(mapBackendTestCase) : [];
    if (mapped.length > 0) this.casesCache.set(datasetId, mapped);
    return mapped;
  }

  async saveTestCase(datasetId: string, testCase: TestCase): Promise<void> {
    this.casesCache.delete(datasetId);
    let exists = false;
    try {
      await this.client.put(
        `/api/datasets/${encodeURIComponent(datasetId)}/cases/${encodeURIComponent(testCase.id)}`,
        {
          name: testCase.name,
          category: testCase.category,
          input: testCase.input,
          expectedOutput: testCase.expectedOutput,
          expectedBehavior: testCase.expectedOutput,
          evaluatorType: testCase.evaluatorType,
          evaluatorConfig: testCase.evaluatorConfig,
          severity: testCase.severity,
          tags: testCase.tags,
          metadata: testCase.metadata,
        }
      );
      exists = true;
    } catch (err: any) {
      if (err instanceof ApiError && err.status === 404) {
        exists = false;
      } else {
        throw err;
      }
    }

    if (!exists) {
      await this.client.post(
        `/api/datasets/${encodeURIComponent(datasetId)}/cases`,
        {
          id: testCase.id,
          name: testCase.name,
          category: testCase.category,
          input: testCase.input,
          expectedOutput: testCase.expectedOutput,
          expectedBehavior: testCase.expectedOutput,
          evaluatorType: testCase.evaluatorType,
          evaluatorConfig: testCase.evaluatorConfig,
          severity: testCase.severity,
          tags: testCase.tags,
          metadata: testCase.metadata,
        }
      );
    }
  }

  async deleteTestCase(datasetId: string, caseId: string): Promise<void> {
    this.casesCache.delete(datasetId);
    await this.client.delete(
      `/api/datasets/${encodeURIComponent(datasetId)}/cases/${encodeURIComponent(caseId)}`
    );
  }

  // ── Model Versions ────────────────────────────────────────
  async getVersions(projectId?: string): Promise<ModelVersion[]> {
    const params = projectId ? { projectId } : undefined;
    const res = await this.client.get<{ versions: any[] }>('/api/versions', params);
    return Array.isArray(res?.versions) ? res.versions.map(mapBackendVersion) : [];
  }

  async getVersionById(id: string): Promise<ModelVersion | null> {
    const versions = await this.getVersions();
    return versions.find((v) => v.id === id) || null;
  }

  async saveVersion(version: ModelVersion): Promise<void> {
    let exists = false;
    try {
      await this.client.put(`/api/versions/${encodeURIComponent(version.id)}`, {
        provider: version.provider,
        model: version.modelIdentifier,
        displayName: version.name,
        systemPrompt: version.systemPrompt,
        promptVersion: version.promptVersion,
        temperature: version.temperature,
        maxTokens: version.maxTokens,
        reasoningEffort: version.reasoningEffort,
      });
      exists = true;
    } catch (err: any) {
      if (err instanceof ApiError && err.status === 404) {
        exists = false;
      } else {
        throw err;
      }
    }

    if (!exists) {
      await this.client.post('/api/versions', {
        id: version.id,
        projectId: (version as any).projectId || 'proj-checkout-agent',
        provider: version.provider,
        model: version.modelIdentifier,
        displayName: version.name,
        systemPrompt: version.systemPrompt,
        promptVersion: version.promptVersion,
        temperature: version.temperature,
        maxTokens: version.maxTokens,
        reasoningEffort: version.reasoningEffort,
      });
    }
  }

  async deleteVersion(id: string): Promise<void> {
    await this.client.delete(`/api/versions/${encodeURIComponent(id)}`);
  }

  // ── Project Settings ──────────────────────────────────────
  async getProjectSettings(projectId: string): Promise<RegressionSettings | null> {
    const cached = this.settingsCache.get(projectId);
    if (cached) return cached;
    try {
      const res = await this.client.get<any>(`/api/projects/${encodeURIComponent(projectId)}/settings`);
      const mapped = mapBackendSettings(res);
      this.settingsCache.set(projectId, mapped);
      return mapped;
    } catch (err: any) {
      if (err instanceof ApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  async saveProjectSettings(projectId: string, settings: RegressionSettings): Promise<void> {
    this.settingsCache.set(projectId, settings);
    await this.client.put(`/api/projects/${encodeURIComponent(projectId)}/settings`, {
      minAccuracy: settings.minAccuracyPercent,
      maxDegradation: settings.maxAccuracyDegradationPercent,
      latencyTolerance: settings.maxLatencyIncreasePercent,
      maxFailureRate: settings.maxFailureRatePercent,
      minCoverage: settings.minEvaluationCoveragePercent,
      minEvaluatedCases: settings.minimumEvaluatedCases,
    });
  }

  // ── Evaluation Runs ───────────────────────────────────────
  async getEvaluationRuns(projectId?: string): Promise<EvaluationRun[]> {
    const params = projectId ? { projectId } : undefined;
    const res = await this.client.get<{ runs: EvaluationRun[] }>('/api/evaluations/runs', params);
    let runs = Array.isArray(res?.runs) ? res.runs : [];

    // Ensure execution mode, metrics, and domain defaults
    runs = runs.map((run) => {
      let mode: 'LIVE' | 'SAVED' | 'REFERENCE' = run.executionMode || 'SAVED';
      if (run.baselineVersion?.provider === 'demo') {
        mode = 'REFERENCE';
      }

      const totalCases = run.metrics?.totalCases ?? (run.caseResults?.length || 0);
      const hasData = totalCases > 0 && (run.metrics?.candidateAccuracy != null || run.metrics?.candidateQualityScore != null);
      const isReg = hasData && Boolean(run.regressionDecision?.isRegression);
      return {
        ...run,
        projectId: run.projectId || projectId || 'proj-checkout-agent',
        datasetId: run.datasetId || 'ds-checkout-golden',
        datasetName: run.datasetName || 'Checkout Reliability Suite',
        executionMode: mode,
        caseResults: Array.isArray(run.caseResults) ? run.caseResults : Array.isArray((run as any).results) ? (run as any).results : [],
        regressionDecision: {
          isRegression: run.regressionDecision?.isRegression ?? isReg,
          verdict: run.regressionDecision?.verdict ?? (!hasData ? 'INSUFFICIENT_EVIDENCE' : isReg ? 'REGRESSION_DETECTED' : 'NO_REGRESSION'),
          summary: run.regressionDecision?.summary ?? (!hasData ? 'No completed evaluation data' : isReg ? 'Regression detected in evaluation' : 'No regressions detected'),
          violatedRules: Array.isArray(run.regressionDecision?.violatedRules) ? run.regressionDecision.violatedRules : [],
          regressionCategories: Array.isArray(run.regressionDecision?.regressionCategories) ? run.regressionDecision.regressionCategories : [],
        },
        releaseDecision: run.releaseDecision || {
          status: !hasData ? 'INSUFFICIENT_EVIDENCE' : isReg ? 'BLOCK' : 'PASS',
          decidedBy: 'System',
          decidedAt: run.timestamp || new Date().toISOString(),
        },
        metrics: {
          ...(run.metrics || {}),
          totalCases: totalCases,
        },
      } as EvaluationRun;
    });

    runs.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    if (projectId) {
      return runs.filter((r) => r.projectId === projectId);
    }
    return runs;
  }

  async getEvaluationRunById(id: string): Promise<EvaluationRun | null> {
    try {
      const res = await this.client.get<EvaluationRun>(`/api/evaluations/runs/${encodeURIComponent(id)}`);
      if (!res) return null;
      const totalCases = res.metrics?.totalCases ?? (res.caseResults?.length || 0);
      const hasData = totalCases > 0 && (res.metrics?.candidateAccuracy != null || res.metrics?.candidateQualityScore != null);
      const isReg = hasData && Boolean(res.regressionDecision?.isRegression);
      return {
        ...res,
        caseResults: Array.isArray(res.caseResults) ? res.caseResults : Array.isArray((res as any).results) ? (res as any).results : [],
        regressionDecision: {
          isRegression: res.regressionDecision?.isRegression ?? isReg,
          verdict: res.regressionDecision?.verdict ?? (!hasData ? 'INSUFFICIENT_EVIDENCE' : isReg ? 'REGRESSION_DETECTED' : 'NO_REGRESSION'),
          summary: res.regressionDecision?.summary ?? (!hasData ? 'No completed evaluation data' : isReg ? 'Regression detected in evaluation' : 'No regressions detected'),
          violatedRules: Array.isArray(res.regressionDecision?.violatedRules) ? res.regressionDecision.violatedRules : [],
          regressionCategories: Array.isArray(res.regressionDecision?.regressionCategories) ? res.regressionDecision.regressionCategories : [],
        },
      };
    } catch (err: any) {
      if (err instanceof ApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  async getEvaluationResults(runId: string): Promise<TestCaseResult[]> {
    const res = await this.client.get<{ results: TestCaseResult[] }>(
      `/api/evaluations/runs/${encodeURIComponent(runId)}/results`
    );
    return Array.isArray(res?.results) ? res.results : [];
  }

  async getEvaluationFailures(runId: string): Promise<TestCaseResult[]> {
    const res = await this.client.get<{ failures: TestCaseResult[] }>(
      `/api/evaluations/runs/${encodeURIComponent(runId)}/failures`
    );
    return Array.isArray(res?.failures) ? res.failures : [];
  }

  async updateReleaseDecision(runId: string, decision: string, justification?: string): Promise<any> {
    return this.client.patch(`/api/evaluations/runs/${encodeURIComponent(runId)}/release-decision`, {
      decision,
      justification: justification?.trim() || `Release decision: ${decision}`,
    });
  }

  async saveEvaluationRun(run: EvaluationRun): Promise<void> {
    if (run.releaseDecision?.status) {
      const justification = run.releaseDecision.reason?.trim() || `Release decision: ${run.releaseDecision.status}`;
      await this.updateReleaseDecision(run.id, run.releaseDecision.status, justification);
    }
  }

  async deleteEvaluationRun(id: string): Promise<void> {
    await this.client.delete(`/api/evaluations/runs/${encodeURIComponent(id)}`);
  }

  // ── Active Project & UI Preferences ───────────────────────
  getActiveProjectId(): string {
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(STORAGE_KEYS.ACTIVE_PROJECT_ID) || 'proj-checkout-agent';
    }
    return 'proj-checkout-agent';
  }

  setActiveProjectId(id: string): void {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEYS.ACTIVE_PROJECT_ID, id);
    }
  }

  getStoreRawOutputs(): boolean {
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(STORAGE_KEYS.PRIVACY_STORE_RAW_OUTPUTS) !== 'false';
    }
    return true;
  }

  setStoreRawOutputs(enabled: boolean): void {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEYS.PRIVACY_STORE_RAW_OUTPUTS, enabled ? 'true' : 'false');
    }
  }

  // ── Demo Reset ────────────────────────────────────────────
  async resetToSeedData(): Promise<void> {
    try {
      await this.client.post('/api/seed/reset');
    } catch {
      try {
        await this.client.post('/api/reset');
      } catch {}
    }
  }
}

export const apiRepository = new ApiRepository();
