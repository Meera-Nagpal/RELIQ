/* ============================================================
   RELIQ — Evaluation Run & Release Decision Database Service
   
   Business logic and SQLite persistence for Evaluation Runs:
   - Atomic release decision updates with audit log insertion
   - Database-backed reads for evaluation runs, results, and failures
   - Transparent fallback to data/runs/*.json for un-migrated disk runs
   ============================================================ */

import { getDatabase } from '../db/database';
import { getRunFromDisk, getRunsFromDisk, saveRunToDisk } from '../evaluationService';
import { isSupabaseConfigured, isSupabaseDriverActive, getSupabaseAdmin } from '../db/supabaseClient';
import { supabaseRepository } from '../db/supabaseRepository';

export const ALLOWED_RELEASE_DECISIONS = new Set([
  'PASS',
  'BLOCK',
  'PENDING',
  'SHIP',
  'SHIP_WITH_CONDITIONS',
  'INSUFFICIENT_EVIDENCE',
  'NO_REGRESSION',
  'REGRESSION_DETECTED',
  'GO',
  'WARN',
  'NO_GO',
  'HOLD',
]);

export interface ReleaseDecisionAuditRecord {
  id: string;
  run_id: string;
  previous_decision: string | null;
  new_decision: string;
  justification: string;
  created_at: string;
}

/**
 * Maps an evaluation_results database row to the TypeScript TestCaseResult domain model,
 * preserving both camelCase domain properties and original snake_case fields for full compatibility.
 */
export function mapDbResultToDomain(row: any): any {
  if (!row) return null;
  const isPass = row.passed === null ? null : Boolean(row.passed);
  const isOperationalError = Boolean(
    (row.failure_category && row.failure_category.startsWith('PROVIDER_')) ||
    (row.failure_type && [
      'AUTHENTICATION_ERROR',
      'PROVIDER_FORBIDDEN',
      'PROVIDER_RATE_LIMIT',
      'PROVIDER_SERVER_ERROR',
      'PROVIDER_TIMEOUT',
      'TIMEOUT',
      'PROVIDER_NETWORK_ERROR',
      'NETWORK_ERROR',
      'PROVIDER_CREDITS_EXHAUSTED',
      'PAYMENT_REQUIRED',
    ].includes(row.failure_type))
  );

  return {
    ...row,
    id: row.id,
    runId: row.run_id,
    testCaseId: row.test_case_id,
    testCaseName: row.test_case_id,
    modelVersionId: row.model_version_id,
    provider: row.provider,
    model: row.model,
    response: row.response,
    candidateOutput: row.response,
    baselineOutput: null,
    passed: row.passed,
    isPassed: isPass,
    qualityScore: row.quality_score,
    candidateScore: row.quality_score,
    baselineScore: null,
    latencyMs: row.latency_ms,
    candidateLatencyMs: row.latency_ms,
    baselineLatencyMs: null,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    reasoningTokens: row.reasoning_tokens,
    totalTokens: row.total_tokens,
    cost: row.cost,
    failureType: row.failure_type,
    failureReason: row.failure_type || undefined,
    failureCategory: row.failure_category,
    candidateExecutionStatus: row.failure_type || (isPass === true ? 'PASS' : isPass === false ? 'QUALITY_FAILURE' : undefined),
    executionStatus: row.failure_type || (isPass === true ? 'PASS' : isPass === false ? 'QUALITY_FAILURE' : undefined),
    candidateQualityEvaluated: row.quality_score !== null,
    candidateTransportSuccess: !isOperationalError,
    candidateEvaluationEligible: !isOperationalError,
    candidateUsage: {
      provider: row.provider,
      model: row.model,
      inputTokens: row.input_tokens ?? 0,
      outputTokens: row.output_tokens ?? 0,
      reasoningTokens: row.reasoning_tokens ?? 0,
      totalTokens: row.total_tokens ?? 0,
      latencyMs: row.latency_ms ?? 0,
      estimatedCostUsd: row.cost ?? 0,
    },
    createdAt: row.created_at,
  };
}

export class EvaluationDbService {
  /**
   * Inserts an initial evaluation run record with RUNNING status.
   * Ensures parent project and dataset exist to satisfy foreign key constraints.
   */
  createEvaluationRun(data: {
    id: string;
    projectId: string;
    datasetId: string;
    datasetVersion?: string;
    datasetSourceType?: string;
    totalCases: number;
    selectedCaseCount?: number;
    startedAt?: string;
    userId?: string;
  }): void {
    if (isSupabaseDriverActive()) {
      const now = data.startedAt || new Date().toISOString();
      const resolvedVersion = data.datasetVersion || '1.0.0';
      const resolvedSourceType = data.datasetSourceType || 'builtin';
      const selectedCaseCount = data.selectedCaseCount ?? data.totalCases;

      const runRecord = {
        id: data.id,
        project_id: data.projectId,
        dataset_id: data.datasetId,
        dataset_version: resolvedVersion,
        dataset_source_type: resolvedSourceType,
        status: 'RUNNING',
        total_cases: data.totalCases,
        selected_case_count: selectedCaseCount,
        evaluated_cases: 0,
        passed_cases: 0,
        failed_cases: 0,
        skipped_cases: 0,
        cancelled_cases: 0,
        started_at: now,
        last_heartbeat_at: now,
        user_id: data.userId || null,
      };

      supabaseRepository.saveEvaluationRun(runRecord).catch((err) => {
        console.error('[RELIQ Supabase] Error creating evaluation run:', err.message);
      });
      return;
    }

    const db = getDatabase();
    const now = data.startedAt || new Date().toISOString();

    // Ensure referenced project exists
    const proj = db.prepare('SELECT id FROM projects WHERE id = ?').get(data.projectId);
    if (!proj) {
      db.prepare(`
        INSERT OR IGNORE INTO projects (id, name, description, user_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(data.projectId, data.projectId, 'Auto-created project for evaluation run', data.userId || null, now, now);
    }

    // Ensure referenced dataset exists
    const ds = db.prepare('SELECT id, version, source_type FROM datasets WHERE id = ?').get(data.datasetId) as any;
    if (!ds) {
      db.prepare(`
        INSERT OR IGNORE INTO datasets (id, project_id, name, description, source_type, version, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
      `).run(
        data.datasetId,
        data.projectId,
        data.datasetId,
        'Auto-created dataset for evaluation run',
        data.datasetSourceType || 'builtin',
        data.datasetVersion || '1.0.0',
        now,
        now
      );
    }

    const resolvedVersion = data.datasetVersion || ds?.version || '1.0.0';
    const resolvedSourceType = data.datasetSourceType || ds?.source_type || 'builtin';
    const selectedCaseCount = data.selectedCaseCount ?? data.totalCases;

    db.prepare(`
      INSERT OR REPLACE INTO evaluation_runs (
        id, project_id, dataset_id, dataset_version, dataset_source_type,
        status, total_cases, selected_case_count, evaluated_cases,
        passed_cases, failed_cases, skipped_cases, cancelled_cases,
        pass_rate, quality_score, started_at, last_heartbeat_at, user_id,
        completed_at, release_decision, release_reason
      ) VALUES (?, ?, ?, ?, ?, 'RUNNING', ?, ?, 0, 0, 0, 0, 0, NULL, NULL, ?, ?, ?, NULL, NULL, NULL)
    `).run(
      data.id,
      data.projectId,
      data.datasetId,
      resolvedVersion,
      resolvedSourceType,
      data.totalCases,
      selectedCaseCount,
      now,
      now,
      data.userId || null
    );
  }

  /**
   * Updates the heartbeat timestamp and progress counts of an active evaluation run.
   */
  async updateRunHeartbeat(
    runId: string,
    telemetry?: {
      evaluatedIncrement?: number;
      passedIncrement?: number;
      failedIncrement?: number;
      evaluatedCases?: number;
      passedCases?: number;
      failedCases?: number;
    }
  ): Promise<void> {
    const now = new Date().toISOString();
    if (isSupabaseDriverActive()) {
      try {
        const updates: Record<string, any> = {
          last_heartbeat_at: now,
        };
        if (telemetry?.evaluatedCases !== undefined) {
          updates.evaluated_cases = telemetry.evaluatedCases;
        }
        if (telemetry?.passedCases !== undefined) {
          updates.passed_cases = telemetry.passedCases;
        }
        if (telemetry?.failedCases !== undefined) {
          updates.failed_cases = telemetry.failedCases;
        }
        await supabaseRepository.updateEvaluationRunProgress(runId, updates);
      } catch (err: any) {
        console.error(`[RELIQ Supabase] updateRunHeartbeat error: ${err.message}`);
      }
      return;
    }

    try {
      const db = getDatabase();
      if (telemetry?.evaluatedCases !== undefined) {
        db.prepare(`
          UPDATE evaluation_runs
          SET last_heartbeat_at = ?,
              evaluated_cases = ?,
              passed_cases = COALESCE(?, passed_cases),
              failed_cases = COALESCE(?, failed_cases)
          WHERE id = ?
        `).run(now, telemetry.evaluatedCases, telemetry.passedCases ?? null, telemetry.failedCases ?? null, runId);
      } else if (telemetry?.evaluatedIncrement) {
        db.prepare(`
          UPDATE evaluation_runs
          SET last_heartbeat_at = ?,
              evaluated_cases = evaluated_cases + ?,
              passed_cases = passed_cases + ?,
              failed_cases = failed_cases + ?
          WHERE id = ?
        `).run(now, telemetry.evaluatedIncrement, telemetry.passedIncrement || 0, telemetry.failedIncrement || 0, runId);
      } else {
        db.prepare(`
          UPDATE evaluation_runs
          SET last_heartbeat_at = ?
          WHERE id = ?
        `).run(now, runId);
      }
    } catch {}
  }

  /**
   * Persists an individual test case result to evaluation_results table.
   * Telemetry and quality scores are strictly NULL if not evaluable or if operational errors occurred.
   */
  recordCaseResult(
    runId: string,
    candidateVersion: any,
    caseResult: any
  ): void {
    this.recordCaseResultsBatch(runId, candidateVersion, [caseResult]);
  }

  /**
   * Persists a batch of test case results inside a single SQLite transaction,
   * reusing prepared statements and eliminating N+1 foreign-key SELECT queries.
   */
  recordCaseResultsBatch(
    runId: string,
    candidateVersion: any,
    caseResults: any[]
  ): void {
    if (!Array.isArray(caseResults) || caseResults.length === 0) return;

    if (isSupabaseDriverActive()) {
      const now = new Date().toISOString();
      const records: any[] = [];
      let passedCount = 0;
      let failedCount = 0;
      for (const result of caseResults) {
        const caseId = result.testCaseId || result.caseKey || result.id;
        const resId = `res-${runId}-${caseId}`;
        const isPass = result.passed !== undefined ? (result.passed ? 1 : 0) : null;
        if (isPass === 1) passedCount++;
        else if (isPass === 0) failedCount++;

        records.push({
          id: resId,
          run_id: runId,
          test_case_id: caseId,
          model_version_id: candidateVersion?.id || 'v-unknown',
          provider: candidateVersion?.provider || result.provider || 'unknown',
          model: candidateVersion?.model || result.model || 'unknown',
          response: result.response ?? result.candidateOutput ?? '',
          passed: isPass,
          quality_score: result.qualityScore ?? null,
          latency_ms: result.latencyMs ?? 0,
          input_tokens: result.inputTokens ?? 0,
          output_tokens: result.outputTokens ?? 0,
          reasoning_tokens: result.reasoningTokens ?? 0,
          total_tokens: result.totalTokens ?? 0,
          cost: result.cost ?? 0,
          failure_type: result.failureType || null,
          failure_category: result.failureCategory || null,
          created_at: now,
        });
      }

      // Persist results directly into evaluation_results table
      supabaseRepository.saveEvaluationResults(records).catch((err) => {
        console.error('[RELIQ Supabase] Error saving case results batch:', err.message);
      });

      // Update evaluation_runs heartbeat and progress
      this.updateRunHeartbeat(runId, {
        evaluatedIncrement: records.length,
        passedIncrement: passedCount,
        failedIncrement: failedCount,
      }).catch((err) => {
        console.error('[RELIQ Supabase] Error updating heartbeat on batch:', err.message);
      });
      return;
    }

    const db = getDatabase();
    const now = new Date().toISOString();

    const runRow = db
      .prepare('SELECT project_id, dataset_id FROM evaluation_runs WHERE id = ?')
      .get(runId) as any;
    const dsId = runRow?.dataset_id || 'ds-checkout-golden';
    const pId = runRow?.project_id || 'proj-checkout-agent';

    const insertTestCaseStmt = db.prepare(`
      INSERT OR IGNORE INTO test_cases (id, dataset_id, name, category, input, expected_behavior, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertResultStmt = db.prepare(`
      INSERT OR REPLACE INTO evaluation_results (
        id, run_id, test_case_id, model_version_id, provider, model,
        response, passed, quality_score, latency_ms, input_tokens,
        output_tokens, reasoning_tokens, total_tokens, cost,
        failure_type, failure_category, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let passedCount = 0;
    let failedCount = 0;
    for (const c of caseResults) {
      if (c.passed === true) passedCount++;
      else if (c.passed === false) failedCount++;
    }

    const tx = db.transaction((items: any[]) => {
      if (candidateVersion?.id) {
        db.prepare(`
          INSERT OR IGNORE INTO model_versions (id, project_id, provider, model, display_name, system_prompt, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          candidateVersion.id,
          pId,
          candidateVersion.provider || 'cerebras',
          candidateVersion.modelIdentifier || 'gpt-oss-120b',
          candidateVersion.name || candidateVersion.id,
          candidateVersion.systemPrompt || '',
          now,
          now
        );
      }

      for (const caseResult of items) {
        const resultId = `res_${runId}_${caseResult.testCaseId || Math.random().toString(36).substring(2, 8)}`;

        const passedVal =
          caseResult.passed === null || caseResult.passed === undefined
            ? null
            : caseResult.passed
            ? 1
            : 0;

        // Quality score is strictly NULL if quality was not evaluated (e.g. provider error)
        const qualityScoreVal =
          caseResult.candidateQualityEvaluated === false
            ? null
            : caseResult.candidateScore !== null && caseResult.candidateScore !== undefined
            ? caseResult.candidateScore
            : null;

        // Latency is strictly NULL if transport failed or not evaluation eligible
        const latencyVal =
          caseResult.candidateTransportSuccess === false || caseResult.candidateEvaluationEligible === false
            ? null
            : caseResult.candidateLatencyMs !== null && caseResult.candidateLatencyMs !== undefined
            ? caseResult.candidateLatencyMs
            : null;

        const usage = caseResult.candidateUsage;
        const inputTokens =
          usage?.inputTokens !== undefined && caseResult.candidateTransportSuccess !== false
            ? usage.inputTokens
            : null;
        const outputTokens =
          usage?.outputTokens !== undefined && caseResult.candidateTransportSuccess !== false
            ? usage.outputTokens
            : null;
        const reasoningTokens =
          usage?.reasoningTokens !== undefined && caseResult.candidateTransportSuccess !== false
            ? usage.reasoningTokens
            : null;
        const totalTokens =
          usage?.totalTokens !== undefined && caseResult.candidateTransportSuccess !== false
            ? usage.totalTokens
            : null;
        const cost =
          usage?.estimatedCostUsd !== undefined &&
          caseResult.candidateTransportSuccess !== false &&
          usage.estimatedCostUsd !== null
            ? usage.estimatedCostUsd
            : null;

        let failureType = caseResult.candidateExecutionStatus || caseResult.executionStatus;
        if (failureType === 'PASS') {
          failureType = undefined;
        }
        const failureCategory =
          caseResult.failureCategory || (failureType === 'QUALITY_FAILURE' ? 'QUALITY_FAILURE' : undefined);

        if (caseResult.testCaseId) {
          insertTestCaseStmt.run(
            caseResult.testCaseId,
            dsId,
            caseResult.testCaseName || caseResult.testCaseId,
            caseResult.category || 'General',
            caseResult.input || '',
            caseResult.expectedOutput || caseResult.expectedBehavior || '',
            now,
            now
          );
        }

        insertResultStmt.run(
          resultId,
          runId,
          caseResult.testCaseId || null,
          candidateVersion?.id || null,
          candidateVersion?.provider || 'unknown',
          candidateVersion?.modelIdentifier || 'unknown',
          caseResult.candidateOutput || '',
          passedVal,
          qualityScoreVal,
          latencyVal,
          inputTokens,
          outputTokens,
          reasoningTokens,
          totalTokens,
          cost,
          failureType || null,
          failureCategory || null,
          now
        );
      }
    });

    tx(caseResults);

    // Update heartbeat and live case counts in SQLite evaluation_runs table
    this.updateRunHeartbeat(runId, {
      evaluatedIncrement: caseResults.length,
      passedIncrement: passedCount,
      failedIncrement: failedCount,
    });
  }

  /**
   * Finalizes an evaluation run with completed metrics and release decision.
   */
  finalizeEvaluationRun(finalRun: any): void {
    const runId = finalRun.id;
    const now = finalRun.timestamp || new Date().toISOString();

    const totalCases = finalRun.metrics?.totalCases ?? finalRun.caseResults?.length ?? 0;
    const selectedCaseCount = finalRun.selectedScenarioCount ?? totalCases;
    const evaluatedCases = finalRun.metrics?.evaluatedCases ?? finalRun.metrics?.candidateEvaluatedCases ?? 0;
    const passedCases = finalRun.metrics?.candidatePassed ?? 0;
    const failedCases = Math.max(0, evaluatedCases - passedCases);
    const skippedCases = finalRun.skippedScenarioCount ?? finalRun.metrics?.skippedCases ?? 0;
    const cancelledCases = finalRun.cancelledScenarioCount ?? finalRun.metrics?.cancelledCases ?? 0;
    const passRate = evaluatedCases > 0 ? (finalRun.metrics?.candidatePassRate ?? null) : null;
    const qualityScore = evaluatedCases > 0 ? (finalRun.metrics?.candidateQualityScore ?? null) : null;
    const releaseDecision = finalRun.releaseDecision?.status || null;
    const releaseReason = finalRun.releaseDecision?.reason || null;
    const datasetVersion = finalRun.datasetVersion || '1.0.0';
    const datasetSourceType = finalRun.datasetSourceType || 'builtin';

    if (isSupabaseDriverActive()) {
      const runRecord = {
        id: runId,
        project_id: finalRun.projectId || 'proj-checkout-agent',
        dataset_id: finalRun.datasetId || 'ds-checkout-golden',
        dataset_version: datasetVersion,
        dataset_source_type: datasetSourceType,
        status: 'COMPLETED',
        total_cases: totalCases,
        selected_case_count: selectedCaseCount,
        evaluated_cases: evaluatedCases,
        passed_cases: passedCases,
        failed_cases: failedCases,
        skipped_cases: skippedCases,
        cancelled_cases: cancelledCases,
        pass_rate: passRate,
        quality_score: qualityScore,
        started_at: finalRun.timestamp || now,
        completed_at: now,
        release_decision: releaseDecision,
        release_reason: releaseReason,
        run_json: finalRun,
      };

      return (async () => {
        try {
          await supabaseRepository.saveEvaluationRun(runRecord);
        } catch (err: any) {
          console.error('[RELIQ Supabase] Error finalizing evaluation run:', err.message);
        }
      })() as any;
    }

    const db = getDatabase();
    let serializedRun: string | null = null;
    try {
      serializedRun = JSON.stringify(finalRun);
    } catch {}

    db.prepare(`
      UPDATE evaluation_runs
      SET status = 'COMPLETED',
          dataset_version = ?,
          dataset_source_type = ?,
          total_cases = ?,
          selected_case_count = ?,
          evaluated_cases = ?,
          passed_cases = ?,
          failed_cases = ?,
          skipped_cases = ?,
          cancelled_cases = ?,
          pass_rate = ?,
          quality_score = ?,
          completed_at = ?,
          release_decision = ?,
          release_reason = ?,
          run_json = ?
      WHERE id = ?
    `).run(
      datasetVersion,
      datasetSourceType,
      totalCases,
      selectedCaseCount,
      evaluatedCases,
      passedCases,
      failedCases,
      skippedCases,
      cancelledCases,
      passRate,
      qualityScore,
      now,
      releaseDecision,
      releaseReason,
      serializedRun,
      runId
    );
  }

  /**
   * Persists a completed evaluation run (creates row if missing, records case results, and finalizes).
   */
  saveEvaluationRun(finalRun: any): void {
    if (isSupabaseDriverActive()) {
      const runId = finalRun.id;
      const now = finalRun.timestamp || new Date().toISOString();
      const totalCases = finalRun.metrics?.totalCases ?? finalRun.caseResults?.length ?? 0;
      const selectedCaseCount = finalRun.selectedScenarioCount ?? totalCases;
      const evaluatedCases = finalRun.metrics?.evaluatedCases ?? finalRun.metrics?.candidateEvaluatedCases ?? 0;
      const passedCases = finalRun.metrics?.candidatePassed ?? 0;
      const failedCases = Math.max(0, evaluatedCases - passedCases);
      const skippedCases = finalRun.skippedScenarioCount ?? finalRun.metrics?.skippedCases ?? 0;
      const cancelledCases = finalRun.cancelledScenarioCount ?? finalRun.metrics?.cancelledCases ?? 0;
      const passRate = evaluatedCases > 0 ? (finalRun.metrics?.candidatePassRate ?? null) : null;
      const qualityScore = evaluatedCases > 0 ? (finalRun.metrics?.candidateQualityScore ?? null) : null;
      const releaseDecision = finalRun.releaseDecision?.status || null;
      const releaseReason = finalRun.releaseDecision?.reason || null;
      const datasetVersion = finalRun.datasetVersion || '1.0.0';
      const datasetSourceType = finalRun.datasetSourceType || 'builtin';

      const runRecord = {
        id: runId,
        project_id: finalRun.projectId || 'proj-checkout-agent',
        dataset_id: finalRun.datasetId || 'ds-checkout-golden',
        dataset_version: datasetVersion,
        dataset_source_type: datasetSourceType,
        status: 'COMPLETED',
        total_cases: totalCases,
        selected_case_count: selectedCaseCount,
        evaluated_cases: evaluatedCases,
        passed_cases: passedCases,
        failed_cases: failedCases,
        skipped_cases: skippedCases,
        cancelled_cases: cancelledCases,
        pass_rate: passRate,
        quality_score: qualityScore,
        started_at: finalRun.timestamp || now,
        completed_at: now,
        release_decision: releaseDecision,
        release_reason: releaseReason,
        run_json: finalRun,
      };

      const resultsRecords: any[] = [];
      if (Array.isArray(finalRun.caseResults)) {
        for (const r of finalRun.caseResults) {
          resultsRecords.push({
            id: `res-${runId}-${r.testCaseId || r.id || Math.random().toString(36).substring(2, 8)}`,
            run_id: runId,
            test_case_id: r.testCaseId || r.id,
            model_version_id: finalRun.candidateVersion?.id || 'v-unknown',
            provider: r.provider || finalRun.candidateVersion?.provider || 'unknown',
            model: r.model || finalRun.candidateVersion?.model || 'unknown',
            response: r.response || r.candidateOutput || '',
            passed: r.passed !== undefined ? (r.passed ? 1 : 0) : null,
            quality_score: r.qualityScore ?? null,
            latency_ms: r.latencyMs ?? 0,
            input_tokens: r.inputTokens ?? 0,
            output_tokens: r.outputTokens ?? 0,
            reasoning_tokens: r.reasoningTokens ?? 0,
            total_tokens: r.totalTokens ?? 0,
            cost: r.cost ?? 0,
            failure_type: r.failureType || null,
            failure_category: r.failureCategory || null,
            created_at: now,
          });
        }
      }

      supabaseRepository.saveEvaluationRun(runRecord, resultsRecords).catch((err) => {
        console.error('[RELIQ Supabase] Error saving evaluation run:', err.message);
      });
      return;
    }

    const db = getDatabase();
    const existing = db.prepare('SELECT id FROM evaluation_runs WHERE id = ?').get(finalRun.id);
    if (!existing) {
      this.createEvaluationRun({
        id: finalRun.id,
        projectId: finalRun.projectId || 'proj-checkout-agent',
        datasetId: finalRun.datasetId || 'ds-checkout-golden',
        datasetVersion: finalRun.datasetVersion || '1.0.0',
        datasetSourceType: finalRun.datasetSourceType || 'builtin',
        totalCases: finalRun.metrics?.totalCases ?? finalRun.totalScenarioCount ?? finalRun.caseResults?.length ?? 0,
        selectedCaseCount: finalRun.selectedScenarioCount ?? finalRun.metrics?.totalCases ?? finalRun.caseResults?.length ?? 0,
        startedAt: finalRun.timestamp,
      });
    }
    if (Array.isArray(finalRun.caseResults) && finalRun.caseResults.length > 0) {
      this.recordCaseResultsBatch(finalRun.id, finalRun.candidateVersion, finalRun.caseResults);
    }
    this.finalizeEvaluationRun(finalRun);
  }

  /**
   * Marks an evaluation run as failed.
   */
  failEvaluationRun(runId: string, errorMessage: string): void {
    if (isSupabaseDriverActive()) {
      const now = new Date().toISOString();
      supabaseRepository.saveEvaluationRun({
        id: runId,
        status: 'FAILED',
        completed_at: now,
        release_reason: errorMessage,
      }).catch((err) => {
        console.error('[RELIQ Supabase] Error failing evaluation run:', err.message);
      });
      return;
    }

    const db = getDatabase();
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE evaluation_runs
      SET status = 'FAILED',
          completed_at = ?,
          release_reason = ?
      WHERE id = ?
    `).run(now, errorMessage, runId);
  }

  /**
   * Recovers zombie/stale evaluation runs left in 'RUNNING' status across server restarts.
   * If a run was running but its last heartbeat is older than maxHeartbeatAgeMs (default 60s),
   * marks it as FAILED with a clear operational reason.
   */
  async recoverStaleRuns(maxHeartbeatAgeMs = 60000): Promise<number> {
    const thresholdIso = new Date(Date.now() - maxHeartbeatAgeMs).toISOString();
    const now = new Date().toISOString();
    const reason = 'Worker heartbeat expired: evaluation process interrupted or restarted by host.';

    if (isSupabaseDriverActive()) {
      if (!isSupabaseConfigured()) {
        return 0;
      }
      try {
        const supabase = getSupabaseAdmin();
        const { data, error } = await supabase
          .from('evaluation_runs')
          .update({
            status: 'FAILED',
            completed_at: now,
            release_reason: reason,
          })
          .eq('status', 'RUNNING')
          .or(`last_heartbeat_at.lt.${thresholdIso},and(last_heartbeat_at.is.null,started_at.lt.${thresholdIso})`)
          .select('id');
        if (error) {
          if (error.message.includes('last_heartbeat_at')) {
            // Supabase schema doesn't have last_heartbeat_at column; fall back to started_at
            const fallback = await supabase
              .from('evaluation_runs')
              .update({
                status: 'FAILED',
                completed_at: now,
                release_reason: reason,
              })
              .eq('status', 'RUNNING')
              .lt('started_at', thresholdIso)
              .select('id');
            if (fallback.error) {
              console.error('[RELIQ Supabase] Error recovering stale runs:', fallback.error.message);
              return 0;
            }
            return fallback.data?.length || 0;
          }
          console.error('[RELIQ Supabase] Error recovering stale runs:', error.message);
          return 0;
        }
        return data?.length || 0;
      } catch (err: any) {
        console.error('[RELIQ Supabase] Stale run recovery error:', err.message);
        return 0;
      }
    }

    try {
      const db = getDatabase();
      const res = db.prepare(`
        UPDATE evaluation_runs
        SET status = 'FAILED',
            completed_at = ?,
            release_reason = ?
        WHERE status = 'RUNNING'
          AND (
            (last_heartbeat_at IS NOT NULL AND last_heartbeat_at < ?)
            OR (last_heartbeat_at IS NULL AND started_at < ?)
          )
      `).run(now, reason, thresholdIso, thresholdIso);
      return res.changes;
    } catch {
      return 0;
    }
  }

  /**
   * Retrieves all evaluation runs. Merges SQLite runs with disk runs, avoiding duplicates.
   */
  getEvaluationRuns(projectId?: string, userId?: string): any[] | Promise<any[]> {
    if (isSupabaseDriverActive()) {
      return (async () => {
        const rows = await supabaseRepository.getAllEvaluationRuns(projectId, userId);
        let diskRuns: any[] = [];
        try {
          diskRuns = getRunsFromDisk();
          if (projectId) {
            diskRuns = diskRuns.filter((r) => r.projectId === projectId);
          }
          if (userId) {
            diskRuns = diskRuns.filter((r) => !r.userId || r.userId === userId);
          }
        } catch {}
        const diskMap = new Map<string, any>(diskRuns.map((r) => [r.id, r]));

        return rows.map((sRun) => {
          let parsed: any = null;
          if (sRun.run_json) {
            try {
              parsed = typeof sRun.run_json === 'string' ? JSON.parse(sRun.run_json) : sRun.run_json;
            } catch {}
          }
          // Authoritative Supabase JSON takes precedence over ephemeral disk files (PERF-04)
          const base = parsed || diskMap.get(sRun.id);
          if (base) {
            const isReg = sRun.release_decision === 'BLOCK' || sRun.release_decision === 'REGRESSION_DETECTED';
            const summaryReport = base.comparisonReport
              ? { ...base.comparisonReport, caseResults: [] }
              : base.comparisonReport;
            return {
              ...base,
              caseResults: [], // Omit bulky case results in run list summaries for fast loading
              ...(summaryReport !== undefined ? { comparisonReport: summaryReport } : {}),
              status: sRun.status || base.status,
              datasetVersion: sRun.dataset_version || base.datasetVersion || '1.0.0',
              datasetSourceType: sRun.dataset_source_type || base.datasetSourceType || 'builtin',
              totalScenarioCount: base.totalScenarioCount ?? sRun.total_cases,
              selectedScenarioCount: sRun.selected_case_count ?? base.selectedScenarioCount ?? sRun.total_cases,
              skippedScenarioCount: sRun.skipped_cases ?? base.skippedScenarioCount ?? 0,
              cancelledScenarioCount: sRun.cancelled_cases ?? base.cancelledScenarioCount ?? 0,
              durationMs: base.durationMs ?? (sRun.completed_at ? new Date(sRun.completed_at).getTime() - new Date(sRun.started_at).getTime() : 0),
              metrics: {
                ...base.metrics,
                totalCases: sRun.total_cases,
                evaluatedCases: sRun.evaluated_cases,
                candidateEvaluatedCases: sRun.evaluated_cases,
                candidatePassed: sRun.passed_cases,
                candidatePassRate: sRun.pass_rate,
                candidateQualityScore: sRun.quality_score,
                skippedCases: sRun.skipped_cases ?? base.metrics?.skippedCases ?? 0,
                cancelledCases: sRun.cancelled_cases ?? base.metrics?.cancelledCases ?? 0,
              },
              regressionDecision: base.regressionDecision ? {
                ...base.regressionDecision,
                isRegression: sRun.release_decision ? isReg : base.regressionDecision.isRegression,
                verdict: sRun.release_decision === 'INSUFFICIENT_EVIDENCE'
                  ? 'INSUFFICIENT_EVIDENCE'
                  : sRun.release_decision
                  ? (isReg ? 'REGRESSION_DETECTED' : base.regressionDecision.verdict)
                  : base.regressionDecision.verdict,
                violatedRules: base.regressionDecision.violatedRules || [],
                regressionCategories: base.regressionDecision.regressionCategories || [],
              } : {
                isRegression: isReg,
                verdict: sRun.evaluated_cases === 0 || sRun.release_decision === 'INSUFFICIENT_EVIDENCE'
                  ? 'INSUFFICIENT_EVIDENCE'
                  : isReg ? 'REGRESSION_DETECTED' : 'NO_REGRESSION',
                summary: sRun.release_reason || '',
                violatedRules: sRun.release_reason && isReg ? [sRun.release_reason] : [],
                regressionCategories: [],
              },
              releaseDecision: {
                ...base.releaseDecision,
                status: sRun.release_decision || base.releaseDecision?.status,
                reason: sRun.release_reason || base.releaseDecision?.reason,
              },
            };
          }
          const isReg = sRun.release_decision === 'BLOCK' || sRun.release_decision === 'REGRESSION_DETECTED';
          return {
            id: sRun.id,
            projectId: sRun.project_id,
            datasetId: sRun.dataset_id,
            datasetVersion: sRun.dataset_version || '1.0.0',
            datasetSourceType: sRun.dataset_source_type || 'builtin',
            caseResults: [], // Omit bulky case results in run list summaries for fast loading
            totalScenarioCount: sRun.total_cases + (sRun.skipped_cases ?? 0),
            selectedScenarioCount: sRun.selected_case_count ?? sRun.total_cases,
            skippedScenarioCount: sRun.skipped_cases ?? 0,
            cancelledScenarioCount: sRun.cancelled_cases ?? 0,
            status: sRun.status,
            timestamp: sRun.started_at,
            durationMs: sRun.completed_at
              ? new Date(sRun.completed_at).getTime() - new Date(sRun.started_at).getTime()
              : 0,
            metrics: {
              totalCases: sRun.total_cases,
              evaluatedCases: sRun.evaluated_cases,
              candidateEvaluatedCases: sRun.evaluated_cases,
              candidatePassed: sRun.passed_cases,
              candidatePassRate: sRun.pass_rate,
              candidateQualityScore: sRun.quality_score,
              skippedCases: sRun.skipped_cases ?? 0,
              cancelledCases: sRun.cancelled_cases ?? 0,
            },
            regressionDecision: {
              isRegression: isReg,
              verdict: sRun.evaluated_cases === 0 ? 'INSUFFICIENT_EVIDENCE' : isReg ? 'REGRESSION_DETECTED' : 'NO_REGRESSION',
              summary: sRun.release_reason || '',
              violatedRules: sRun.release_reason && isReg ? [sRun.release_reason] : [],
              regressionCategories: [],
            },
            releaseDecision: {
              status: sRun.release_decision,
              reason: sRun.release_reason,
              decidedAt: sRun.completed_at || sRun.started_at,
            },
            rootCauses: [],
          };
        });
      })();
    }

    const db = getDatabase();
    let query = 'SELECT * FROM evaluation_runs';
    const conditions: string[] = [];
    const params: any[] = [];
    if (projectId) {
      conditions.push('project_id = ?');
      params.push(projectId);
    }
    if (userId) {
      conditions.push('(user_id = ? OR user_id IS NULL)');
      params.push(userId);
    }
    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }
    query += ' ORDER BY started_at DESC';
    const dbRuns = db.prepare(query).all(...params) as any[];

    let diskRuns = getRunsFromDisk();
    if (projectId) {
      diskRuns = diskRuns.filter((r) => r.projectId === projectId);
    }
    if (userId) {
      diskRuns = diskRuns.filter((r) => !r.userId || r.userId === userId);
    }
    const runMap = new Map<string, any>();

    // Add disk runs first
    for (const dRun of diskRuns) {
      runMap.set(dRun.id, dRun);
    }

    // Override/supplement with SQLite runs
    for (const sRun of dbRuns) {
      let parsedJsonRun: any = null;
      if (sRun.run_json) {
        try {
          parsedJsonRun = JSON.parse(sRun.run_json);
        } catch {}
      }
      const existing = runMap.get(sRun.id) || parsedJsonRun;
      if (existing) {
        const isReg = sRun.release_decision === 'BLOCK' || sRun.release_decision === 'REGRESSION_DETECTED';
        const summaryReport = existing.comparisonReport
          ? { ...existing.comparisonReport, caseResults: [] }
          : existing.comparisonReport;
        runMap.set(sRun.id, {
          ...existing,
          caseResults: [], // Omit bulky case results in run list summaries for fast loading
          ...(summaryReport !== undefined ? { comparisonReport: summaryReport } : {}),
          status: sRun.status,
          datasetVersion: sRun.dataset_version || existing.datasetVersion || '1.0.0',
          datasetSourceType: sRun.dataset_source_type || existing.datasetSourceType || 'builtin',
          totalScenarioCount: existing.totalScenarioCount ?? sRun.total_cases,
          selectedScenarioCount: sRun.selected_case_count ?? existing.selectedScenarioCount ?? sRun.total_cases,
          skippedScenarioCount: sRun.skipped_cases ?? existing.skippedScenarioCount ?? 0,
          cancelledScenarioCount: sRun.cancelled_cases ?? existing.cancelledScenarioCount ?? 0,
          durationMs: existing.durationMs ?? (sRun.completed_at ? new Date(sRun.completed_at).getTime() - new Date(sRun.started_at).getTime() : 0),
          metrics: {
            ...existing.metrics,
            totalCases: sRun.total_cases,
            evaluatedCases: sRun.evaluated_cases,
            candidateEvaluatedCases: sRun.evaluated_cases,
            candidatePassed: sRun.passed_cases,
            candidatePassRate: sRun.pass_rate,
            candidateQualityScore: sRun.quality_score,
            skippedCases: sRun.skipped_cases ?? existing.metrics?.skippedCases ?? 0,
            cancelledCases: sRun.cancelled_cases ?? existing.metrics?.cancelledCases ?? 0,
          },
          regressionDecision: existing.regressionDecision ? {
            ...existing.regressionDecision,
            isRegression: sRun.release_decision ? isReg : existing.regressionDecision.isRegression,
            verdict: sRun.release_decision === 'INSUFFICIENT_EVIDENCE'
              ? 'INSUFFICIENT_EVIDENCE'
              : sRun.release_decision
              ? (isReg ? 'REGRESSION_DETECTED' : existing.regressionDecision.verdict)
              : existing.regressionDecision.verdict,
            violatedRules: existing.regressionDecision.violatedRules || [],
            regressionCategories: existing.regressionDecision.regressionCategories || [],
          } : {
            isRegression: isReg,
            verdict: sRun.evaluated_cases === 0 || sRun.release_decision === 'INSUFFICIENT_EVIDENCE'
              ? 'INSUFFICIENT_EVIDENCE'
              : isReg ? 'REGRESSION_DETECTED' : 'NO_REGRESSION',
            summary: sRun.release_reason || '',
            violatedRules: sRun.release_reason && isReg ? [sRun.release_reason] : [],
            regressionCategories: [],
          },
          releaseDecision: {
            ...existing.releaseDecision,
            status: sRun.release_decision || existing.releaseDecision?.status,
            reason: sRun.release_reason || existing.releaseDecision?.reason,
          },
        });
      } else {
        const isReg = sRun.release_decision === 'BLOCK' || sRun.release_decision === 'REGRESSION_DETECTED';
        runMap.set(sRun.id, {
          id: sRun.id,
          projectId: sRun.project_id,
          datasetId: sRun.dataset_id,
          datasetVersion: sRun.dataset_version || '1.0.0',
          datasetSourceType: sRun.dataset_source_type || 'builtin',
          totalScenarioCount: sRun.total_cases + (sRun.skipped_cases ?? 0),
          selectedScenarioCount: sRun.selected_case_count ?? sRun.total_cases,
          skippedScenarioCount: sRun.skipped_cases ?? 0,
          cancelledScenarioCount: sRun.cancelled_cases ?? 0,
          status: sRun.status,
          timestamp: sRun.started_at,
          durationMs: sRun.completed_at
            ? new Date(sRun.completed_at).getTime() - new Date(sRun.started_at).getTime()
            : 0,
          metrics: {
            totalCases: sRun.total_cases,
            evaluatedCases: sRun.evaluated_cases,
            candidateEvaluatedCases: sRun.evaluated_cases,
            candidatePassed: sRun.passed_cases,
            candidatePassRate: sRun.pass_rate,
            candidateQualityScore: sRun.quality_score,
            skippedCases: sRun.skipped_cases ?? 0,
            cancelledCases: sRun.cancelled_cases ?? 0,
          },
          regressionDecision: {
            isRegression: isReg,
            verdict: sRun.evaluated_cases === 0 ? 'INSUFFICIENT_EVIDENCE' : isReg ? 'REGRESSION_DETECTED' : 'NO_REGRESSION',
            summary: sRun.release_reason || '',
            violatedRules: sRun.release_reason && isReg ? [sRun.release_reason] : [],
            regressionCategories: [],
          },
          releaseDecision: {
            status: sRun.release_decision,
            reason: sRun.release_reason,
            decidedAt: sRun.completed_at || sRun.started_at,
          },
          caseResults: [], // Omit bulky case results in run list summaries for fast loading
          rootCauses: [],
        });
      }
    }

    const merged = Array.from(runMap.values());
    return merged.sort(
      (a, b) =>
        new Date(b.timestamp || b.started_at).getTime() -
        new Date(a.timestamp || a.started_at).getTime()
    );
  }

  /**
   * Retrieves a single evaluation run by ID from SQLite or disk.
   * Supports pagination and case inclusion filtering.
   */
  getEvaluationRunById(
    id: string,
    options?: { limit?: number; offset?: number; includeCases?: boolean }
  ): (any | null) | Promise<any | null> {
    const applyPagination = (run: any) => {
      if (!run) return run;
      const allCases = Array.isArray(run.caseResults) ? run.caseResults : [];
      const totalCases = allCases.length;
      if (options?.includeCases === false) {
        return {
          ...run,
          caseResults: [],
          totalCases,
          casesPagination: { limit: 0, offset: 0, total: totalCases },
        };
      }
      if (options?.limit !== undefined && options.limit > 0) {
        const offset = Math.max(0, options.offset || 0);
        const paginated = allCases.slice(offset, offset + options.limit);
        return {
          ...run,
          caseResults: paginated,
          totalCases,
          casesPagination: { limit: options.limit, offset, total: totalCases },
        };
      }
      return run;
    };

    if (isSupabaseDriverActive()) {
      return (async () => {
        const sRun = await supabaseRepository.getEvaluationRunById(id);
        const diskRun = getRunFromDisk(id);
        if (!sRun) return applyPagination(diskRun) || null;
        if (sRun.run_json) {
          try {
            const parsed = typeof sRun.run_json === 'string' ? JSON.parse(sRun.run_json) : sRun.run_json;
            if (diskRun && (!parsed.caseResults || parsed.caseResults.length === 0)) {
              parsed.caseResults = diskRun.caseResults;
            }
            if (sRun.release_decision && parsed.releaseDecision) {
              parsed.releaseDecision.status = sRun.release_decision;
              parsed.releaseDecision.reason = sRun.release_reason || '';
            }
            if (sRun.release_decision && parsed.regressionDecision) {
              const isReg = sRun.release_decision === 'BLOCK' || sRun.release_decision === 'REGRESSION_DETECTED';
              parsed.regressionDecision.isRegression = isReg;
              parsed.regressionDecision.verdict = sRun.release_decision === 'INSUFFICIENT_EVIDENCE'
                ? 'INSUFFICIENT_EVIDENCE'
                : isReg
                ? 'REGRESSION_DETECTED'
                : parsed.regressionDecision.verdict || 'NO_REGRESSION';
            }
            parsed.durationMs = parsed.durationMs ?? (sRun.completed_at ? new Date(sRun.completed_at).getTime() - new Date(sRun.started_at).getTime() : 0);
            return applyPagination(parsed);
          } catch {}
        }
        if (diskRun && Array.isArray(diskRun.caseResults) && diskRun.caseResults.length > 0) {
          return applyPagination({
            ...diskRun,
            status: sRun.status || diskRun.status,
            releaseDecision: {
              ...diskRun.releaseDecision,
              status: sRun.release_decision || diskRun.releaseDecision?.status,
              reason: sRun.release_reason || diskRun.releaseDecision?.reason,
            },
          });
        }
        const resultsRows = await supabaseRepository.getEvaluationResultsByRunId(id);
        const caseResults = resultsRows.map(mapDbResultToDomain);
        const isReg = sRun.release_decision === 'BLOCK' || sRun.release_decision === 'REGRESSION_DETECTED';
        return applyPagination({
          id: sRun.id,
          projectId: sRun.project_id,
          datasetId: sRun.dataset_id,
          datasetVersion: sRun.dataset_version || '1.0.0',
          datasetSourceType: sRun.dataset_source_type || 'builtin',
          user_id: sRun.user_id,
          userId: sRun.user_id,
          last_heartbeat_at: sRun.last_heartbeat_at,
          lastHeartbeatAt: sRun.last_heartbeat_at,
          totalScenarioCount: sRun.total_cases + (sRun.skipped_cases ?? 0),
          selectedScenarioCount: sRun.selected_case_count ?? sRun.total_cases,
          skippedScenarioCount: sRun.skipped_cases ?? 0,
          cancelledScenarioCount: sRun.cancelled_cases ?? 0,
          status: sRun.status,
          timestamp: sRun.started_at,
          durationMs: sRun.completed_at
            ? new Date(sRun.completed_at).getTime() - new Date(sRun.started_at).getTime()
            : 0,
          metrics: {
            totalCases: sRun.total_cases,
            evaluatedCases: sRun.evaluated_cases,
            candidateEvaluatedCases: sRun.evaluated_cases,
            candidatePassed: sRun.passed_cases,
            candidatePassRate: sRun.pass_rate,
            candidateQualityScore: sRun.quality_score,
            skippedCases: sRun.skipped_cases ?? 0,
            cancelledCases: sRun.cancelled_cases ?? 0,
          },
          caseResults,
          regressionDecision: {
            isRegression: isReg,
            verdict: sRun.evaluated_cases === 0 ? 'INSUFFICIENT_EVIDENCE' : isReg ? 'REGRESSION_DETECTED' : 'NO_REGRESSION',
            summary: sRun.release_reason || '',
            violatedRules: sRun.release_reason && isReg ? [sRun.release_reason] : [],
            regressionCategories: [],
          },
          releaseDecision: {
            status: sRun.release_decision,
            reason: sRun.release_reason,
            decidedAt: sRun.completed_at || sRun.started_at,
          },
          rootCauses: [],
        });
      })();
    }

    const db = getDatabase();
    const sRun = db.prepare('SELECT * FROM evaluation_runs WHERE id = ?').get(id) as any;
    let parsedJsonRun: any = null;
    if (sRun?.run_json) {
      try {
        parsedJsonRun = JSON.parse(sRun.run_json);
      } catch {}
    }
    const dRun = getRunFromDisk(id) || parsedJsonRun;

    if (sRun && dRun) {
      const results = (this.getRunResults(id) as any[]) || [];
      const isReg = sRun.release_decision === 'BLOCK' || sRun.release_decision === 'REGRESSION_DETECTED';
      return applyPagination({
        ...dRun,
        status: sRun.status,
        user_id: sRun.user_id || dRun.userId,
        userId: sRun.user_id || dRun.userId,
        last_heartbeat_at: sRun.last_heartbeat_at || dRun.lastHeartbeatAt,
        lastHeartbeatAt: sRun.last_heartbeat_at || dRun.lastHeartbeatAt,
        datasetVersion: sRun.dataset_version || dRun.datasetVersion || '1.0.0',
        datasetSourceType: sRun.dataset_source_type || dRun.datasetSourceType || 'builtin',
        totalScenarioCount: dRun.totalScenarioCount ?? (sRun.total_cases + (sRun.skipped_cases ?? 0)),
        selectedScenarioCount: sRun.selected_case_count ?? dRun.selectedScenarioCount ?? sRun.total_cases,
        skippedScenarioCount: sRun.skipped_cases ?? dRun.skippedScenarioCount ?? 0,
        cancelledScenarioCount: sRun.cancelled_cases ?? dRun.cancelledScenarioCount ?? 0,
        durationMs: dRun.durationMs ?? (sRun.completed_at ? new Date(sRun.completed_at).getTime() - new Date(sRun.started_at).getTime() : 0),
        metrics: {
          ...dRun.metrics,
          totalCases: sRun.total_cases,
          evaluatedCases: sRun.evaluated_cases,
          candidateEvaluatedCases: sRun.evaluated_cases,
          candidatePassed: sRun.passed_cases,
          candidatePassRate: sRun.pass_rate,
          candidateQualityScore: sRun.quality_score,
          skippedCases: sRun.skipped_cases ?? dRun.metrics?.skippedCases ?? 0,
          cancelledCases: sRun.cancelled_cases ?? dRun.metrics?.cancelledCases ?? 0,
        },
        regressionDecision: dRun.regressionDecision ? {
          ...dRun.regressionDecision,
          isRegression: sRun.release_decision ? isReg : dRun.regressionDecision.isRegression,
          verdict: sRun.release_decision === 'INSUFFICIENT_EVIDENCE'
            ? 'INSUFFICIENT_EVIDENCE'
            : sRun.release_decision
            ? (isReg ? 'REGRESSION_DETECTED' : dRun.regressionDecision.verdict)
            : dRun.regressionDecision.verdict,
          violatedRules: dRun.regressionDecision.violatedRules || [],
          regressionCategories: dRun.regressionDecision.regressionCategories || [],
        } : {
          isRegression: isReg,
          verdict: sRun.evaluated_cases === 0 || sRun.release_decision === 'INSUFFICIENT_EVIDENCE'
            ? 'INSUFFICIENT_EVIDENCE'
            : isReg ? 'REGRESSION_DETECTED' : 'NO_REGRESSION',
          summary: sRun.release_reason || '',
          violatedRules: sRun.release_reason && isReg ? [sRun.release_reason] : [],
          regressionCategories: [],
        },
        releaseDecision: {
          ...dRun.releaseDecision,
          status: sRun.release_decision || dRun.releaseDecision?.status,
          reason: sRun.release_reason || dRun.releaseDecision?.reason,
        },
        caseResults:
          dRun.caseResults &&
          dRun.caseResults.length > 0 &&
          (dRun.caseResults[0].evaluatorScores !== undefined || dRun.caseResults[0].baselineOutput !== undefined)
            ? dRun.caseResults
            : results.length > 0
            ? results
            : dRun.caseResults,
      });
    }

    if (sRun) {
      const results = (this.getRunResults(id) as any[]) || [];
      const isReg = sRun.release_decision === 'BLOCK' || sRun.release_decision === 'REGRESSION_DETECTED';
      return applyPagination({
        id: sRun.id,
        projectId: sRun.project_id,
        datasetId: sRun.dataset_id,
        datasetVersion: sRun.dataset_version || '1.0.0',
        datasetSourceType: sRun.dataset_source_type || 'builtin',
        user_id: sRun.user_id,
        userId: sRun.user_id,
        last_heartbeat_at: sRun.last_heartbeat_at,
        lastHeartbeatAt: sRun.last_heartbeat_at,
        totalScenarioCount: sRun.total_cases + (sRun.skipped_cases ?? 0),
        selectedScenarioCount: sRun.selected_case_count ?? sRun.total_cases,
        skippedScenarioCount: sRun.skipped_cases ?? 0,
        cancelledScenarioCount: sRun.cancelled_cases ?? 0,
        status: sRun.status,
        timestamp: sRun.started_at,
        durationMs: sRun.completed_at
          ? new Date(sRun.completed_at).getTime() - new Date(sRun.started_at).getTime()
          : 0,
        metrics: {
          totalCases: sRun.total_cases,
          evaluatedCases: sRun.evaluated_cases,
          candidateEvaluatedCases: sRun.evaluated_cases,
          candidatePassed: sRun.passed_cases,
          candidatePassRate: sRun.pass_rate,
          candidateQualityScore: sRun.quality_score,
          skippedCases: sRun.skipped_cases ?? 0,
          cancelledCases: sRun.cancelled_cases ?? 0,
        },
        regressionDecision: {
          isRegression: isReg,
          verdict: sRun.evaluated_cases === 0 ? 'INSUFFICIENT_EVIDENCE' : isReg ? 'REGRESSION_DETECTED' : 'NO_REGRESSION',
          summary: sRun.release_reason || '',
          violatedRules: sRun.release_reason && isReg ? [sRun.release_reason] : [],
          regressionCategories: [],
        },
        releaseDecision: {
          status: sRun.release_decision,
          reason: sRun.release_reason,
          decidedAt: sRun.completed_at || sRun.started_at,
        },
        rootCauses: [],
        caseResults: results,
        results,
        ...sRun,
      });
    }

    return applyPagination(dRun) || null;
  }

  /**
   * Retrieves evaluation results for a given run ID.
   */
  getRunResults(runId: string): any[] | Promise<any[]> {
    if (isSupabaseDriverActive()) {
      return (async () => {
        const rows = await supabaseRepository.getEvaluationResultsByRunId(runId);
        if (rows && rows.length > 0) {
          return rows.map(mapDbResultToDomain);
        }
        const diskRun = getRunFromDisk(runId);
        if (diskRun && Array.isArray(diskRun.caseResults) && diskRun.caseResults.length > 0) {
          return diskRun.caseResults.map((c, i) => ({
            ...c,
            id: `res-${runId}-${c.testCaseId || i}`,
            run_id: runId,
            runId,
            test_case_id: c.testCaseId,
            testCaseName: c.testCaseName || c.testCaseId,
            model_version_id: diskRun.candidateVersion?.id,
            modelVersionId: diskRun.candidateVersion?.id,
            provider: diskRun.candidateVersion?.provider,
            model: diskRun.candidateVersion?.modelIdentifier,
            response: c.candidateOutput,
            passed: c.passed === null || c.passed === undefined ? null : (c.passed ? 1 : 0),
            quality_score: c.candidateScore,
            qualityScore: c.candidateScore,
            latency_ms: c.candidateLatencyMs,
            input_tokens: c.candidateUsage?.inputTokens ?? 0,
            output_tokens: c.candidateUsage?.outputTokens ?? 0,
            cost: (c as any).candidateCost ?? (c as any).cost ?? 0,
            failure_category: c.failureCategory,
            failureCategory: c.failureCategory,
            failure_reason: c.failureReason,
            failureReason: c.failureReason,
            is_regression: c.isRegression ? 1 : 0,
            isRegression: Boolean(c.isRegression),
          }));
        }
        return [];
      })();
    }

    const db = getDatabase();
    const rows = db
      .prepare('SELECT * FROM evaluation_results WHERE run_id = ? ORDER BY created_at ASC')
      .all(runId);

    if (rows && rows.length > 0) {
      return rows.map(mapDbResultToDomain);
    }

    // Fallback: extract caseResults from disk run
    const diskRun = getRunFromDisk(runId);
    if (diskRun && Array.isArray(diskRun.caseResults)) {
      return diskRun.caseResults.map((c, i) => ({
        ...c,
        id: `res-${runId}-${c.testCaseId || i}`,
        run_id: runId,
        runId,
        test_case_id: c.testCaseId,
        testCaseName: c.testCaseName || c.testCaseId,
        model_version_id: diskRun.candidateVersion?.id,
        modelVersionId: diskRun.candidateVersion?.id,
        provider: diskRun.candidateVersion?.provider,
        model: diskRun.candidateVersion?.modelIdentifier,
        response: c.candidateOutput,
        passed: c.passed === null || c.passed === undefined ? null : (c.passed ? 1 : 0),
        quality_score: c.candidateScore,
        qualityScore: c.candidateScore,
        latency_ms: c.candidateLatencyMs,
        input_tokens: c.candidateUsage?.inputTokens ?? 0,
        output_tokens: c.candidateUsage?.outputTokens ?? 0,
        reasoning_tokens: c.candidateUsage?.reasoningTokens ?? 0,
        total_tokens: c.candidateUsage?.totalTokens ?? 0,
        cost: c.candidateUsage?.estimatedCostUsd ?? 0,
        failure_type: c.executionStatus,
        failure_category: c.failureCategory,
        created_at: diskRun.timestamp,
      }));
    }

    return [];
  }

  /**
   * Retrieves only failed evaluation results for a given run ID.
   */
  getRunFailures(runId: string): any[] | Promise<any[]> {
    if (isSupabaseDriverActive()) {
      return (async () => {
        const all = (await this.getRunResults(runId)) as any[];
        return all.filter((r) => {
          const isFailed = r.passed === 0 || r.passed === false;
          const hasFailureType = Boolean(r.failure_type || r.failureType);
          const hasFailureCat = Boolean(r.failure_category || r.failureCategory);
          return isFailed || hasFailureType || hasFailureCat;
        });
      })();
    }

    const all = this.getRunResults(runId) as any[];
    return all.filter((r) => {
      const isFailed = r.passed === 0 || r.passed === false;
      const hasFailureType = Boolean(r.failure_type || r.failureType);
      const hasFailureCat = Boolean(r.failure_category || r.failureCategory);
      return isFailed || hasFailureType || hasFailureCat;
    });
  }

  /**
   * Atomically updates release decision and creates an audit record.
   * Rollback complete transaction if any step fails.
   */
  updateReleaseDecision(
    runId: string,
    decision: string,
    justification: string
  ):
    | { runId: string; decision: string; previousDecision: string | null; audit: ReleaseDecisionAuditRecord }
    | Promise<{ runId: string; decision: string; previousDecision: string | null; audit: ReleaseDecisionAuditRecord }> {
    if (!ALLOWED_RELEASE_DECISIONS.has(decision)) {
      const err = new Error(
        `Invalid release decision '${decision}'. Allowed decisions: ${Array.from(ALLOWED_RELEASE_DECISIONS).join(', ')}`
      );
      (err as any).code = 'INVALID_RELEASE_DECISION';
      throw err;
    }

    if (isSupabaseDriverActive()) {
      return (async () => {
        const existingRun = (await this.getEvaluationRunById(runId)) as any;
        if (!existingRun) {
          const err = new Error(`Evaluation run with ID '${runId}' not found`);
          (err as any).code = 'RUN_NOT_FOUND';
          throw err;
        }

        const previousDecision =
          existingRun.releaseDecision?.status ||
          existingRun.release_decision ||
          null;

        const reasonText = justification.trim();
        const now = new Date().toISOString();
        const auditId = `audit-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`;

        await supabaseRepository.updateReleaseDecision(runId, decision, reasonText, previousDecision);

        const auditRecord: ReleaseDecisionAuditRecord = {
          id: auditId,
          run_id: runId,
          previous_decision: previousDecision,
          new_decision: decision,
          justification: reasonText,
          created_at: now,
        };

        return {
          runId,
          decision,
          previousDecision,
          audit: auditRecord,
        };
      })();
    }

    const db = getDatabase();
    const existingRun = this.getEvaluationRunById(runId) as any;
    if (!existingRun) {
      const err = new Error(`Evaluation run with ID '${runId}' not found`);
      (err as any).code = 'RUN_NOT_FOUND';
      throw err;
    }

    const previousDecision =
      existingRun.releaseDecision?.status ||
      existingRun.release_decision ||
      null;

    const now = new Date().toISOString();
    const auditId = `audit-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`;
    const reasonText = justification.trim();

    // Execute atomic SQLite transaction
    const auditRecord = db.transaction(() => {
      // Ensure run exists in SQLite evaluation_runs table
      const inDb = db.prepare('SELECT id FROM evaluation_runs WHERE id = ?').get(runId);

      if (inDb) {
        db.prepare(`
          UPDATE evaluation_runs
          SET release_decision = ?, release_reason = ?
          WHERE id = ?
        `).run(decision, reasonText, runId);
      } else {
        // First sync to evaluation_runs if was only on disk
        const pId = existingRun.projectId || 'proj-checkout-agent';
        const dId = existingRun.datasetId || 'ds-checkout-golden';

        const proj = db.prepare('SELECT id FROM projects WHERE id = ?').get(pId);
        if (!proj) {
          db.prepare(`
            INSERT OR IGNORE INTO projects (id, name, description, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?)
          `).run(pId, pId, 'Auto-created project for evaluation run', now, now);
        }

        const ds = db.prepare('SELECT id FROM datasets WHERE id = ?').get(dId);
        if (!ds) {
          db.prepare(`
            INSERT OR IGNORE INTO datasets (id, project_id, name, description, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(dId, pId, dId, 'Auto-created dataset for evaluation run', now, now);
        }

        db.prepare(`
          INSERT INTO evaluation_runs (
            id, project_id, dataset_id, status, total_cases, evaluated_cases,
            passed_cases, failed_cases, pass_rate, quality_score, started_at,
            completed_at, release_decision, release_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          runId,
          pId,
          dId,
          existingRun.status || 'COMPLETED',
          existingRun.metrics?.totalCases ?? 0,
          existingRun.metrics?.evaluatedCases ?? existingRun.metrics?.candidateEvaluatedCases ?? 0,
          existingRun.metrics?.candidatePassed ?? 0,
          existingRun.metrics?.regressedCasesCount ?? 0,
          existingRun.metrics?.candidatePassRate ?? 0,
          existingRun.metrics?.candidateQualityScore ?? 0,
          existingRun.timestamp || now,
          now,
          decision,
          reasonText
        );
      }

      // Insert audit record
      db.prepare(`
        INSERT INTO release_decision_audit (
          id, run_id, previous_decision, new_decision, justification, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(auditId, runId, previousDecision, decision, reasonText, now);

      return {
        id: auditId,
        run_id: runId,
        previous_decision: previousDecision,
        new_decision: decision,
        justification: reasonText,
        created_at: now,
      };
    })();

    // Also update disk JSON file if present to keep disk representation in sync
    const diskRun = getRunFromDisk(runId);
    if (diskRun) {
      diskRun.releaseDecision = {
        status: decision as any,
        decidedBy: 'Supervisor / Release Engineer',
        decidedAt: now,
        reason: reasonText,
      };
      saveRunToDisk(diskRun);
    }

    if (isSupabaseConfigured() && process.env.RELIQ_DB_DRIVER !== 'sqlite') {
      supabaseRepository.updateReleaseDecision(runId, decision, reasonText, previousDecision).catch((err) => {
        console.warn('[RELIQ Supabase Sync] Async release decision sync notice:', err.message);
      });
    }

    return {
      runId,
      decision,
      previousDecision,
      audit: auditRecord,
    };
  }
}

export const evaluationDbService = new EvaluationDbService();
