import type { DatabaseSync } from 'node:sqlite';
import type {
  TenantScopedTaskRepository,
  Task,
  CreateTaskInput,
  UpdateTaskInput,
  TaskQueryOptions,
  TaskRecoveryResult,
  AgentPromptTaskPayload,
  AgentPromptDispatchResult,
  TaskSchedule,
  TaskRun,
  TaskRunQueryOptions,
  TaskRunsListResult,
  TaskScheduleType,
  TaskScheduleMisfirePolicy,
  TaskScheduleOverlapPolicy,
  TaskPriority,
} from '@enkeep/platform-operations';
import {
  validateAgentPromptPayload,
  validateAgentPromptResult,
  generateTaskId,
  generateScheduleId,
  generateRunId,
  validateTaskId,
  validateRunId,
  validateIdempotencyKey,
  validateClaimantId,
  validateCanonicalDueDate,
  validateTaskTitle,
  validateTaskPriority,
  validateScheduleType,
  validateCronExpression,
  validateIntervalSeconds,
  validateMisfirePolicy,
  validateOverlapPolicy,
  validateTimezone,
  computeNextRun,
  TASK_PROTOCOL_ERROR_CODES,
  TaskNotFoundError,
  TaskAlreadyClaimedError,
  TaskAlreadyCompletedError,
  TaskLeaseExpiredError,
  TaskConflictError,
  ValidationError,
  PlatformOperationsError,
  validateUpdateTaskInput,
} from '@enkeep/platform-operations';
import {
  parsePlatformTaskRow,
  parseTaskScheduleRow,
  parseTaskRunRow,
  queryOne,
  queryAll,
  getString,
  getNullableString,
  getNullableNumber,
  getNumber,
  getJson,
  withImmediateTransactionSync,
  type DbParam,
  type DbRow,
} from '../utils/db.js';

export class SqliteTenantScopedTaskRepository implements TenantScopedTaskRepository {
  readonly userId: string;
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync, userId: string) {
    this.db = db;
    this.userId = userId;
  }

  private hasScheduleSchema(): boolean {
    try {
      this.db.prepare('SELECT schedule_type FROM platform_tasks LIMIT 0').all();
      return true;
    } catch {
      return false;
    }
  }

  private attachScheduleAndRun(task: Task | null): Task | null {
    if (!task) return null;
    if (!this.hasScheduleSchema()) return task;

    try {
      const scheduleStmt = this.db.prepare('SELECT * FROM task_schedules WHERE task_id = ? AND user_id = ?');
      const schedule = queryOne(scheduleStmt, parseTaskScheduleRow, task.id, this.userId);
      task.schedule = schedule;

      const runStmt = this.db.prepare(`
        SELECT * FROM task_runs
        WHERE task_id = ? AND user_id = ?
        ORDER BY attempt_number DESC, created_at DESC
        LIMIT 1
      `);
      const run = queryOne(runStmt, parseTaskRunRow, task.id, this.userId);
      task.currentRun = run;
    } catch {
      // Ignore if schema tables are missing
    }

    return task;
  }

  async create(input: CreateTaskInput): Promise<Task> {
    const title = validateTaskTitle(input.title);

    let id: string;
    if (input.id !== undefined) {
      id = validateTaskId(input.id);
    } else {
      id = generateTaskId();
    }

    let idempotencyKey: string | null = null;
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
      idempotencyKey = validateIdempotencyKey(input.idempotencyKey);
    }

    const priority = input.priority !== undefined && input.priority !== null
      ? validateTaskPriority(input.priority)
      : 'medium';

    const leaseDurationMs = input.leaseDurationMs || 60_000;
    const maxRetries = input.maxRetries ?? 3;

    // Validate payload against restricted agent_prompt contract (strictly required)
    if (input.payload === undefined || input.payload === null) {
      throw new ValidationError('Task payload is required and must be an agent_prompt payload');
    }
    const validatedPayload = validateAgentPromptPayload(input.payload);
    const payloadStr = JSON.stringify(validatedPayload);

    const scheduleType: TaskScheduleType = validateScheduleType(input.scheduleType);
    let cronExpression: string | null = null;
    let intervalSeconds: number | null = null;
    let normalizedDueDate: string | null = null;

    if (scheduleType === 'once') {
      if (input.dueDate !== undefined && input.dueDate !== null) {
        normalizedDueDate = validateCanonicalDueDate(input.dueDate);
      }
    } else if (scheduleType === 'cron') {
      cronExpression = validateCronExpression(input.cronExpression);
    } else if (scheduleType === 'interval') {
      intervalSeconds = validateIntervalSeconds(input.intervalSeconds);
    }

    const misfirePolicy = input.misfirePolicy ? validateMisfirePolicy(input.misfirePolicy) : 'coalesce';
    const overlapPolicy = input.overlapPolicy ? validateOverlapPolicy(input.overlapPolicy) : 'skip';
    const timezone = validateTimezone(input.timezone);

    const now = new Date();
    const nowIso = now.toISOString();

    const nextRunAt = computeNextRun(
      {
        scheduleType,
        cronExpression,
        intervalSeconds,
        dueDate: normalizedDueDate,
        enabled: true,
        timezone,
      },
      now
    );

    const scheduleId = generateScheduleId();
    const hasSched = this.hasScheduleSchema();

    try {
      withImmediateTransactionSync(this.db, () => {
        if (hasSched) {
          this.db.prepare(`
            INSERT INTO platform_tasks (
              id, user_id, idempotency_key, title, description, assignee, priority,
              status, payload, lease_duration_ms, max_retries, due_date,
              schedule_type, cron_expression, interval_seconds, next_run_at, timezone,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            id,
            this.userId,
            idempotencyKey,
            title,
            input.description ?? null,
            input.assignee ?? null,
            priority,
            payloadStr,
            leaseDurationMs,
            maxRetries,
            normalizedDueDate,
            scheduleType,
            cronExpression,
            intervalSeconds,
            nextRunAt,
            timezone,
            nowIso,
            nowIso
          );

          this.db.prepare(`
            INSERT INTO task_schedules (
              id, task_id, user_id, schedule_type, cron_expression, interval_seconds,
              next_run_at, timezone, enabled, misfire_policy, overlap_policy,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
          `).run(
            scheduleId,
            id,
            this.userId,
            scheduleType,
            cronExpression,
            intervalSeconds,
            nextRunAt,
            timezone,
            misfirePolicy,
            overlapPolicy,
            nowIso,
            nowIso
          );
        } else {
          this.db.prepare(`
            INSERT INTO platform_tasks (
              id, user_id, idempotency_key, title, description, assignee, priority,
              status, payload, lease_duration_ms, max_retries, due_date,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)
          `).run(
            id,
            this.userId,
            idempotencyKey,
            title,
            input.description ?? null,
            input.assignee ?? null,
            priority,
            payloadStr,
            leaseDurationMs,
            maxRetries,
            normalizedDueDate,
            nowIso,
            nowIso
          );
        }
      });
    } catch (err: unknown) {
      if (
        typeof err === 'object' &&
        err !== null &&
        'errcode' in err &&
        typeof (err as { errcode: unknown }).errcode === 'number'
      ) {
        const errcode = (err as { errcode: number }).errcode;
        // SQLite constraint error codes: 2067 (SQLITE_CONSTRAINT_UNIQUE), 1555 (SQLITE_CONSTRAINT_PRIMARYKEY), 19 (SQLITE_CONSTRAINT)
        if (errcode === 2067 || errcode === 1555 || errcode === 19) {
          throw new TaskConflictError(
            id,
            'Task with idempotency key already exists for tenant'
          );
        }
      }
      throw new PlatformOperationsError(
        'Database operation failed',
        TASK_PROTOCOL_ERROR_CODES.UNKNOWN_ERROR
      );
    }

    const created = await this.findById(id);
    if (!created) {
      throw new Error('Failed to retrieve newly created task');
    }
    return created;
  }

  async update(id: string, input: UpdateTaskInput): Promise<Task> {
    const validId = validateTaskId(id);
    const validatedInput = validateUpdateTaskInput(input);

    const now = new Date();
    const nowIso = now.toISOString();
    const hasSched = this.hasScheduleSchema();

    return withImmediateTransactionSync(this.db, () => {
      const taskRow = this.db.prepare('SELECT * FROM platform_tasks WHERE id = ? AND user_id = ?').get(validId, this.userId) as DbRow | undefined;
      if (!taskRow) {
        throw new TaskNotFoundError(validId);
      }

      // 1. Reject claimed or running tasks atomically (HTTP 409)
      const taskStatus = String(taskRow.status);
      if (taskStatus === 'claimed' || taskStatus === 'running') {
        const claimantId = getNullableString(taskRow, 'claimant_id') || 'unknown';
        throw new TaskAlreadyClaimedError(validId, claimantId);
      }

      let schedRow: DbRow | undefined;
      if (hasSched) {
        const activeRun = this.db.prepare(`
          SELECT claimant_id FROM task_runs
          WHERE task_id = ? AND user_id = ?
            AND status IN ('claimed', 'running')
            AND (lease_expires_at IS NULL OR lease_expires_at > ?)
          LIMIT 1
        `).get(validId, this.userId, nowIso) as DbRow | undefined;
        if (activeRun) {
          throw new TaskAlreadyClaimedError(validId, String(activeRun.claimant_id || taskRow.claimant_id || 'unknown'));
        }

        schedRow = this.db.prepare('SELECT * FROM task_schedules WHERE task_id = ? AND user_id = ?').get(validId, this.userId) as DbRow | undefined;
      }

      // 2. Determine whether task is recurring or once
      const existingSchedType =
        (schedRow ? getNullableString(schedRow, 'schedule_type') : null) ??
        getNullableString(taskRow, 'schedule_type') ??
        'once';
      const isRecurring = existingSchedType === 'cron' || existingSchedType === 'interval';

      // 3. Reject terminal once tasks or cancelled/failed recurring tasks
      if (!isRecurring) {
        if (taskStatus === 'completed' || taskStatus === 'cancelled' || taskStatus === 'failed') {
          throw new TaskAlreadyCompletedError(validId);
        }
      } else {
        if (taskStatus === 'cancelled' || taskStatus === 'failed') {
          throw new TaskConflictError(validId, `Recurring task with status "${taskStatus}" cannot be modified`);
        }
      }

      // 4. Merge fields
      const title = validatedInput.title !== undefined ? validatedInput.title : getString(taskRow, 'title');
      const description = validatedInput.description !== undefined ? validatedInput.description : getNullableString(taskRow, 'description');
      const assignee = validatedInput.assignee !== undefined ? validatedInput.assignee : getNullableString(taskRow, 'assignee');
      const priority = validatedInput.priority !== undefined ? validatedInput.priority : (getString(taskRow, 'priority') as TaskPriority);

      // Merge prompt into payload while strictly preserving existing session, space, and other payload bindings
      const existingPayload = getJson<AgentPromptTaskPayload>(taskRow, 'payload');
      if (!existingPayload || typeof existingPayload !== 'object' || existingPayload.type !== 'agent_prompt') {
        throw new Error(`Corrupted task row: missing or invalid agent_prompt payload for task '${validId}'`);
      }
      const newPrompt = validatedInput.prompt ?? validatedInput.payload?.prompt;
      const mergedPayload: AgentPromptTaskPayload = newPrompt !== undefined
        ? { ...existingPayload, prompt: newPrompt }
        : { ...existingPayload };
      const payloadStr = JSON.stringify(mergedPayload);

      // Schedule configuration
      const scheduleType: TaskScheduleType =
        validatedInput.scheduleType ??
        (existingSchedType as TaskScheduleType);
      const cronExpression =
        validatedInput.cronExpression !== undefined
          ? validatedInput.cronExpression
          : (schedRow ? getNullableString(schedRow, 'cron_expression') : getNullableString(taskRow, 'cron_expression'));
      const intervalSeconds =
        validatedInput.intervalSeconds !== undefined
          ? validatedInput.intervalSeconds
          : (schedRow ? getNullableNumber(schedRow, 'interval_seconds') : getNullableNumber(taskRow, 'interval_seconds'));
      const timezone =
        validatedInput.timezone !== undefined
          ? validatedInput.timezone
          : ((schedRow ? getNullableString(schedRow, 'timezone') : null) ?? getNullableString(taskRow, 'timezone') ?? 'UTC');
      const dueDate =
        validatedInput.dueDate !== undefined
          ? validatedInput.dueDate
          : getNullableString(taskRow, 'due_date');
      const misfirePolicy =
        validatedInput.misfirePolicy ??
        (schedRow ? (getNullableString(schedRow, 'misfire_policy') as TaskScheduleMisfirePolicy | null) : null) ??
        'coalesce';
      const overlapPolicy =
        validatedInput.overlapPolicy ??
        (schedRow ? (getNullableString(schedRow, 'overlap_policy') as TaskScheduleOverlapPolicy | null) : null) ??
        'skip';

      // Validate scheduleType specific requirements
      if (scheduleType === 'cron' && !cronExpression) {
        throw new ValidationError('Cron expression is required for cron schedule type');
      }
      if (scheduleType === 'interval' && !intervalSeconds) {
        throw new ValidationError('Interval seconds is required for interval schedule type');
      }

      // Recompute next_run_at if schedule fields changed
      const isScheduleChanged =
        validatedInput.scheduleType !== undefined ||
        validatedInput.cronExpression !== undefined ||
        validatedInput.intervalSeconds !== undefined ||
        validatedInput.dueDate !== undefined ||
        validatedInput.timezone !== undefined;

      const isEnabled = schedRow ? getNumber(schedRow, 'enabled') === 1 : true;
      const pausedAt = schedRow ? getNullableString(schedRow, 'paused_at') : null;
      const lastRunAt = schedRow ? getNullableString(schedRow, 'last_run_at') : null;

      let nextRunAt = schedRow ? getNullableString(schedRow, 'next_run_at') : getNullableString(taskRow, 'next_run_at');

      if (isScheduleChanged) {
        nextRunAt = computeNextRun(
          {
            scheduleType,
            cronExpression: scheduleType === 'cron' ? cronExpression : null,
            intervalSeconds: scheduleType === 'interval' ? intervalSeconds : null,
            dueDate: scheduleType === 'once' ? dueDate : null,
            lastRunAt,
            pausedAt,
            enabled: isEnabled,
            timezone,
          },
          now
        );
      }

      const effectiveCronExpr = scheduleType === 'cron' ? cronExpression : null;
      const effectiveIntervalSec = scheduleType === 'interval' ? intervalSeconds : null;
      const effectiveDueDate = scheduleType === 'once' ? dueDate : null;

      // 5. Update platform_tasks
      if (hasSched) {
        this.db.prepare(`
          UPDATE platform_tasks
          SET title = ?,
              description = ?,
              assignee = ?,
              priority = ?,
              payload = ?,
              due_date = ?,
              schedule_type = ?,
              cron_expression = ?,
              interval_seconds = ?,
              next_run_at = ?,
              timezone = ?,
              updated_at = ?
          WHERE id = ? AND user_id = ?
        `).run(
          title,
          description,
          assignee,
          priority,
          payloadStr,
          effectiveDueDate,
          scheduleType,
          effectiveCronExpr,
          effectiveIntervalSec,
          nextRunAt,
          timezone,
          nowIso,
          validId,
          this.userId
        );

        // 6. Update or insert task_schedules
        if (schedRow) {
          this.db.prepare(`
            UPDATE task_schedules
            SET schedule_type = ?,
                cron_expression = ?,
                interval_seconds = ?,
                next_run_at = ?,
                timezone = ?,
                misfire_policy = ?,
                overlap_policy = ?,
                updated_at = ?
            WHERE task_id = ? AND user_id = ?
          `).run(
            scheduleType,
            effectiveCronExpr,
            effectiveIntervalSec,
            nextRunAt,
            timezone,
            misfirePolicy,
            overlapPolicy,
            nowIso,
            validId,
            this.userId
          );
        } else {
          const scheduleId = generateScheduleId();
          this.db.prepare(`
            INSERT INTO task_schedules (
              id, task_id, user_id, schedule_type, cron_expression, interval_seconds,
              next_run_at, timezone, enabled, misfire_policy, overlap_policy,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
          `).run(
            scheduleId,
            validId,
            this.userId,
            scheduleType,
            effectiveCronExpr,
            effectiveIntervalSec,
            nextRunAt,
            timezone,
            misfirePolicy,
            overlapPolicy,
            nowIso,
            nowIso
          );
        }
      } else {
        this.db.prepare(`
          UPDATE platform_tasks
          SET title = ?,
              description = ?,
              assignee = ?,
              priority = ?,
              payload = ?,
              due_date = ?,
              updated_at = ?
          WHERE id = ? AND user_id = ?
        `).run(
          title,
          description,
          assignee,
          priority,
          payloadStr,
          effectiveDueDate,
          nowIso,
          validId,
          this.userId
        );
      }

      // 7. Refetch and attach schedule and run
      const refreshed = this.db.prepare('SELECT * FROM platform_tasks WHERE id = ? AND user_id = ?').get(validId, this.userId) as DbRow;
      const task = parsePlatformTaskRow(refreshed);
      return this.attachScheduleAndRun(task)!;
    });
  }

  async findById(id: string): Promise<Task | null> {
    const validId = validateTaskId(id);
    const stmt = this.db.prepare('SELECT * FROM platform_tasks WHERE id = ? AND user_id = ?');
    const task = queryOne(stmt, parsePlatformTaskRow, validId, this.userId);
    return this.attachScheduleAndRun(task);
  }

  async findByIdempotencyKey(key: string): Promise<Task | null> {
    const validKey = validateIdempotencyKey(key);
    const stmt = this.db.prepare('SELECT * FROM platform_tasks WHERE user_id = ? AND idempotency_key = ?');
    const task = queryOne(stmt, parsePlatformTaskRow, this.userId, validKey);
    return this.attachScheduleAndRun(task);
  }

  async claim(input: {
    claimantId: string;
    leaseDurationMs: number;
    preferredTaskId?: string;
    now?: Date | string;
  }): Promise<Task | null> {
    const claimantId = validateClaimantId(input.claimantId);
    const preferredTaskId = input.preferredTaskId !== undefined && input.preferredTaskId !== null
      ? validateTaskId(input.preferredTaskId)
      : undefined;

    const clock = input.now ? (typeof input.now === 'string' ? new Date(input.now) : input.now) : new Date();
    const nowIso = clock.toISOString();
    const leaseExpiresAt = new Date(clock.getTime() + input.leaseDurationMs).toISOString();

    const hasSched = this.hasScheduleSchema();

    return withImmediateTransactionSync(this.db, () => {
      let targetTaskId: string | null = null;

      if (preferredTaskId) {
        let row: Record<string, unknown> | undefined;
        if (hasSched) {
          row = this.db.prepare(`
            SELECT t.id, t.status, t.claimant_id, t.lease_expires_at, t.claim_count, t.max_retries,
                   t.due_date, t.schedule_type, t.cron_expression, t.interval_seconds, t.next_run_at,
                   s.enabled as schedule_enabled, s.paused_at as schedule_paused_at, s.overlap_policy,
                   s.schedule_type as s_schedule_type, s.cron_expression as s_cron_expression,
                   s.interval_seconds as s_interval_seconds, s.next_run_at as s_next_run_at
            FROM platform_tasks t
            LEFT JOIN task_schedules s ON t.id = s.task_id
            WHERE t.id = ? AND t.user_id = ?
          `).get(preferredTaskId, this.userId) as Record<string, unknown> | undefined;
        } else {
          row = this.db.prepare(`
            SELECT t.id, t.status, t.claimant_id, t.lease_expires_at, t.claim_count, t.max_retries,
                   t.due_date
            FROM platform_tasks t
            WHERE t.id = ? AND t.user_id = ?
          `).get(preferredTaskId, this.userId) as Record<string, unknown> | undefined;
        }

        if (!row) {
          throw new TaskNotFoundError(preferredTaskId);
        }

        const taskStatus = String(row.status);
        const schedType = (row.s_schedule_type as string) || (row.schedule_type as string) || 'once';
        const cronExpr = row.s_cron_expression || row.cron_expression;
        const intervalSec = row.s_interval_seconds ?? row.interval_seconds;
        const isRecurring =
          schedType === 'cron' ||
          schedType === 'interval' ||
          Boolean(cronExpr) ||
          (typeof intervalSec === 'number' && intervalSec > 0);

        if (taskStatus === 'cancelled') {
          throw new TaskAlreadyCompletedError(preferredTaskId);
        }

        if (!isRecurring && (taskStatus === 'completed' || taskStatus === 'failed')) {
          throw new TaskAlreadyCompletedError(preferredTaskId);
        }

        if (isRecurring && (taskStatus === 'completed' || taskStatus === 'failed')) {
          if (hasSched && (row.schedule_enabled === 0 || row.schedule_paused_at)) {
            return null;
          }
        }

        // If schedule is explicitly paused
        if (hasSched && (row.schedule_enabled === 0 || row.schedule_paused_at)) {
          return null;
        }

        // Check if lease is currently active
        const leaseExp = row.lease_expires_at ? String(row.lease_expires_at) : null;
        const isLeaseActive = leaseExp && new Date(leaseExp).getTime() > clock.getTime();

        const rowOverlapPolicy = row.overlap_policy ? validateOverlapPolicy(row.overlap_policy) : 'skip';
        if ((taskStatus === 'claimed' || taskStatus === 'running') && isLeaseActive) {
          if (hasSched && rowOverlapPolicy === 'skip') {
            return null;
          }
          throw new TaskAlreadyClaimedError(preferredTaskId, String(row.claimant_id || 'unknown'));
        }

        // Overlap policy check: if overlap_policy is 'skip', check if an active run is in progress
        if (hasSched) {
          const overlapPolicy = rowOverlapPolicy;
          if (overlapPolicy === 'skip') {
            const activeRun = this.db.prepare(`
              SELECT id FROM task_runs
              WHERE task_id = ? AND user_id = ?
                AND status IN ('claimed', 'running')
                AND (lease_expires_at IS NULL OR lease_expires_at > ?)
              LIMIT 1
            `).get(preferredTaskId, this.userId, nowIso);
            if (activeRun) {
              return null; // Skip claiming due to overlap policy
            }
          }
        }

        // Check due / next_run_at eligibility
        const due = (row.s_next_run_at ? String(row.s_next_run_at) : null) ??
          (row.next_run_at ? String(row.next_run_at) : (row.due_date ? String(row.due_date) : null));
        if (due && new Date(due).getTime() > clock.getTime()) {
          return null; // Not due yet
        }

        targetTaskId = preferredTaskId;
      } else {
        // General queue: pick highest priority due task
        if (hasSched) {
          const candidate = this.db.prepare(`
            SELECT t.id, t.schedule_type, t.cron_expression, t.interval_seconds, t.next_run_at, t.due_date,
                   s.overlap_policy
            FROM platform_tasks t
            LEFT JOIN task_schedules s ON t.id = s.task_id
            WHERE t.user_id = ?
              AND (s.enabled IS NULL OR s.enabled = 1)
              AND s.paused_at IS NULL
              AND (
                (t.status = 'pending' AND (
                  (COALESCE(s.next_run_at, t.next_run_at) IS NULL AND t.due_date IS NULL)
                  OR (COALESCE(s.next_run_at, t.next_run_at) IS NOT NULL AND COALESCE(s.next_run_at, t.next_run_at) <= ?)
                  OR (COALESCE(s.next_run_at, t.next_run_at) IS NULL AND t.due_date IS NOT NULL AND t.due_date <= ?)
                ))
                OR (
                  (t.status = 'claimed' OR t.status = 'running')
                  AND t.lease_expires_at IS NOT NULL
                  AND t.lease_expires_at <= ?
                  AND t.claim_count < t.max_retries
                  AND (
                    (COALESCE(s.next_run_at, t.next_run_at) IS NULL AND t.due_date IS NULL)
                    OR (COALESCE(s.next_run_at, t.next_run_at) IS NOT NULL AND COALESCE(s.next_run_at, t.next_run_at) <= ?)
                    OR (COALESCE(s.next_run_at, t.next_run_at) IS NULL AND t.due_date IS NOT NULL AND t.due_date <= ?)
                  )
                )
              )
              AND NOT EXISTS (
                SELECT 1 FROM task_runs r
                WHERE r.task_id = t.id AND r.user_id = t.user_id
                  AND r.status IN ('claimed', 'running')
                  AND (r.lease_expires_at IS NULL OR r.lease_expires_at > ?)
                  AND COALESCE(s.overlap_policy, 'skip') = 'skip'
              )
            ORDER BY
              CASE t.priority
                WHEN 'urgent' THEN 1
                WHEN 'high' THEN 2
                WHEN 'medium' THEN 3
                WHEN 'low' THEN 4
                ELSE 5
              END ASC,
              CASE
                WHEN COALESCE(s.next_run_at, t.next_run_at) IS NOT NULL THEN COALESCE(s.next_run_at, t.next_run_at)
                WHEN t.due_date IS NOT NULL THEN t.due_date
                ELSE '9999-99-99T99:99:99.999Z'
              END ASC,
              t.created_at ASC
            LIMIT 1
          `).get(this.userId, nowIso, nowIso, nowIso, nowIso, nowIso, nowIso) as { id: string } | undefined;

          if (candidate) {
            targetTaskId = candidate.id;
          }
        } else {
          const candidate = this.db.prepare(`
            SELECT id FROM platform_tasks
            WHERE user_id = ?
              AND (
                (status = 'pending' AND (due_date IS NULL OR due_date <= ?))
                OR (
                  (status = 'claimed' OR status = 'running')
                  AND lease_expires_at IS NOT NULL
                  AND lease_expires_at <= ?
                  AND claim_count < max_retries
                  AND (due_date IS NULL OR due_date <= ?)
                )
              )
            ORDER BY
              CASE priority
                WHEN 'urgent' THEN 1
                WHEN 'high' THEN 2
                WHEN 'medium' THEN 3
                WHEN 'low' THEN 4
                ELSE 5
              END ASC,
              CASE WHEN due_date IS NOT NULL THEN due_date ELSE '9999-99-99T99:99:99.999Z' END ASC,
              created_at ASC
            LIMIT 1
          `).get(this.userId, nowIso, nowIso, nowIso) as { id: string } | undefined;

          if (candidate) {
            targetTaskId = candidate.id;
          }
        }
      }

      if (!targetTaskId) {
        return null;
      }

      // Fetch task and schedule details
      const taskRow = this.db.prepare('SELECT * FROM platform_tasks WHERE id = ? AND user_id = ?').get(targetTaskId, this.userId) as DbRow;

      if (hasSched) {
        const schedRow = this.db.prepare('SELECT * FROM task_schedules WHERE task_id = ? AND user_id = ?').get(targetTaskId, this.userId) as DbRow | undefined;
        const scheduleType =
          (schedRow ? (getNullableString(schedRow, 'schedule_type') as TaskScheduleType | null) : null) ??
          ((getString(taskRow, 'schedule_type') as TaskScheduleType) ?? 'once');
        const cronExpr =
          (schedRow ? getNullableString(schedRow, 'cron_expression') : null) ??
          getNullableString(taskRow, 'cron_expression');
        const intervalSec =
          (schedRow ? getNullableNumber(schedRow, 'interval_seconds') : null) ??
          getNullableNumber(taskRow, 'interval_seconds');
        const timezone =
          (schedRow ? getNullableString(schedRow, 'timezone') : null) ??
          getNullableString(taskRow, 'timezone') ??
          'UTC';
        const rawScheduledFor =
          (schedRow ? getNullableString(schedRow, 'next_run_at') : null) ??
          getNullableString(taskRow, 'next_run_at') ??
          getNullableString(taskRow, 'due_date');
        const scheduledFor = rawScheduledFor ?? nowIso;
        const priorLastRunAt = schedRow ? getNullableString(schedRow, 'last_run_at') : null;

        // Count prior attempts to determine attempt_number
        const countRow = this.db.prepare('SELECT COUNT(*) as count FROM task_runs WHERE task_id = ? AND user_id = ?').get(targetTaskId, this.userId) as { count: number };
        const attemptNumber = (countRow ? Number(countRow.count) : 0) + 1;

        // Create new task_run row
        const runId = generateRunId();
        this.db.prepare(`
          INSERT INTO task_runs (
            id, task_id, schedule_id, user_id, attempt_number, status, claimant_id,
            lease_expires_at, scheduled_for, started_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'claimed', ?, ?, ?, ?, ?, ?)
        `).run(
          runId,
          targetTaskId,
          schedRow ? getString(schedRow, 'id') : null,
          this.userId,
          attemptNumber,
          claimantId,
          leaseExpiresAt,
          scheduledFor,
          nowIso,
          nowIso,
          nowIso
        );

        // Compute subsequent recurrence for cron/interval schedules immediately to prevent drift
        let subsequentNextRunAt: string | null = null;
        if (scheduleType === 'cron' || scheduleType === 'interval') {
          const scheduledForTime = new Date(scheduledFor).getTime();
          const baseClock = Number.isNaN(scheduledForTime)
            ? clock
            : new Date(Math.max(clock.getTime(), scheduledForTime));

          subsequentNextRunAt = computeNextRun(
            {
              scheduleType,
              cronExpression: cronExpr,
              intervalSeconds: intervalSec,
              scheduledFor: rawScheduledFor,
              lastRunAt: priorLastRunAt,
              enabled: true,
              timezone,
            },
            baseClock
          );
        }

        const nextRunValue =
          subsequentNextRunAt ??
          (schedRow ? getNullableString(schedRow, 'next_run_at') : null) ??
          getNullableString(taskRow, 'next_run_at');

        this.db.prepare(`
          UPDATE platform_tasks
          SET status = 'claimed',
              claimant_id = ?,
              lease_expires_at = ?,
              lease_duration_ms = ?,
              claim_count = claim_count + 1,
              completed_at = NULL,
              next_run_at = ?,
              updated_at = ?
          WHERE id = ? AND user_id = ?
        `).run(
          claimantId,
          leaseExpiresAt,
          input.leaseDurationMs,
          nextRunValue,
          nowIso,
          targetTaskId,
          this.userId
        );

        if (schedRow) {
          this.db.prepare(`
            UPDATE task_schedules
            SET next_run_at = ?,
                last_run_at = ?,
                updated_at = ?
            WHERE task_id = ? AND user_id = ?
          `).run(
            nextRunValue,
            nowIso,
            nowIso,
            targetTaskId,
            this.userId
          );
        }
      } else {
        // Legacy claim
        this.db.prepare(`
          UPDATE platform_tasks
          SET status = 'claimed',
              claimant_id = ?,
              lease_expires_at = ?,
              lease_duration_ms = ?,
              claim_count = claim_count + 1,
              updated_at = ?
          WHERE id = ? AND user_id = ?
        `).run(
          claimantId,
          leaseExpiresAt,
          input.leaseDurationMs,
          nowIso,
          targetTaskId,
          this.userId
        );
      }

      const updatedTaskRow = this.db.prepare('SELECT * FROM platform_tasks WHERE id = ? AND user_id = ?').get(targetTaskId, this.userId) as DbRow;
      const claimedTask = parsePlatformTaskRow(updatedTaskRow);
      return this.attachScheduleAndRun(claimedTask);
    });
  }

  async renewLease(id: string, claimantId: string, leaseDurationMs: number, runId?: string): Promise<Task> {
    const validId = validateTaskId(id);
    const validClaimantId = validateClaimantId(claimantId);

    const now = new Date();
    const nowIso = now.toISOString();
    const newExpiresAt = new Date(now.getTime() + leaseDurationMs).toISOString();

    const hasSched = this.hasScheduleSchema();

    return withImmediateTransactionSync(this.db, () => {
      const renewStmt = this.db.prepare(`
        UPDATE platform_tasks
        SET lease_expires_at = ?,
            lease_duration_ms = ?,
            updated_at = ?
        WHERE id = ?
          AND user_id = ?
          AND claimant_id = ?
          AND status IN ('claimed', 'running')
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at > ?
        RETURNING *
      `);

      const updatedRow = renewStmt.get(
        newExpiresAt,
        leaseDurationMs,
        nowIso,
        validId,
        this.userId,
        validClaimantId,
        nowIso
      ) as DbRow | undefined;

      if (updatedRow) {
        if (hasSched) {
          this.db.prepare(`
            UPDATE task_runs
            SET lease_expires_at = ?,
                updated_at = ?
            WHERE task_id = ? AND user_id = ?
              AND claimant_id = ?
              AND status IN ('claimed', 'running')
              AND lease_expires_at > ?
              ${runId ? 'AND id = ?' : ''}
          `).run(
            ...(runId
              ? [newExpiresAt, nowIso, validId, this.userId, validClaimantId, nowIso, runId]
              : [newExpiresAt, nowIso, validId, this.userId, validClaimantId, nowIso])
          );
        }

        const task = parsePlatformTaskRow(updatedRow);
        return this.attachScheduleAndRun(task)!;
      }

      // If changes === 0, inspect record to classify exact error
      const existing = this.db.prepare('SELECT * FROM platform_tasks WHERE id = ? AND user_id = ?').get(validId, this.userId) as DbRow | undefined;
      if (!existing) {
        throw new TaskNotFoundError(validId);
      }
      const st = String(existing.status);
      if (st === 'completed' || st === 'failed' || st === 'cancelled') {
        throw new TaskAlreadyCompletedError(validId);
      }
      if (existing.claimant_id !== validClaimantId) {
        throw new TaskAlreadyClaimedError(validId, String(existing.claimant_id || 'unknown'));
      }
      if (!existing.lease_expires_at || new Date(String(existing.lease_expires_at)).getTime() <= now.getTime()) {
        throw new TaskLeaseExpiredError(validId);
      }

      throw new TaskAlreadyClaimedError(validId, String(existing.claimant_id || 'unknown'));
    });
  }

  async complete(
    id: string,
    claimantId: string,
    result: AgentPromptDispatchResult,
    runId?: string,
    tokenUsage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number },
    now?: Date | string
  ): Promise<Task> {
    const validId = validateTaskId(id);
    const validClaimantId = validateClaimantId(claimantId);
    const validatedResult = validateAgentPromptResult(result);

    const completedAtTime = validatedResult.completedAt ? new Date(validatedResult.completedAt) : null;
    const clock = now
      ? (typeof now === 'string' ? new Date(now) : now)
      : (completedAtTime && !Number.isNaN(completedAtTime.getTime()) ? completedAtTime : new Date());
    const nowIso = clock.toISOString();
    const resultStr = JSON.stringify(validatedResult);
    const hasSched = this.hasScheduleSchema();

    return withImmediateTransactionSync(this.db, () => {
      const taskRow = this.db.prepare('SELECT * FROM platform_tasks WHERE id = ? AND user_id = ?').get(validId, this.userId) as DbRow | undefined;
      if (!taskRow) {
        throw new TaskNotFoundError(validId);
      }

      let isRecurring = false;
      let schedType: TaskScheduleType = 'once';
      let cronExpr: string | null = null;
      let intervalSec: number | null = null;
      let timezone = 'UTC';
      let scheduleEnabled = true;
      let schedulePausedAt: string | null = null;
      let scheduleLastRunAt: string | null = null;
      let existingNextRunAt: string | null = null;
      let schedRow: DbRow | undefined;

      if (hasSched) {
        schedRow = this.db.prepare('SELECT * FROM task_schedules WHERE task_id = ? AND user_id = ?').get(validId, this.userId) as DbRow | undefined;
        const rawSchedType = (getNullableString(taskRow, 'schedule_type') as TaskScheduleType | null) ?? 'once';
        const tableSchedType = schedRow ? (getNullableString(schedRow, 'schedule_type') as TaskScheduleType | null) : null;
        schedType = tableSchedType ?? rawSchedType;
        cronExpr = schedRow ? getNullableString(schedRow, 'cron_expression') : getNullableString(taskRow, 'cron_expression');
        intervalSec = schedRow ? getNullableNumber(schedRow, 'interval_seconds') : getNullableNumber(taskRow, 'interval_seconds');
        timezone = (schedRow ? getNullableString(schedRow, 'timezone') : null) ?? getNullableString(taskRow, 'timezone') ?? 'UTC';
        scheduleEnabled = schedRow ? getNumber(schedRow, 'enabled') === 1 : true;
        schedulePausedAt = schedRow ? getNullableString(schedRow, 'paused_at') : null;
        scheduleLastRunAt = schedRow ? getNullableString(schedRow, 'last_run_at') : null;
        existingNextRunAt = (schedRow ? getNullableString(schedRow, 'next_run_at') : null) ?? getNullableString(taskRow, 'next_run_at');
        isRecurring =
          rawSchedType === 'cron' ||
          rawSchedType === 'interval' ||
          tableSchedType === 'cron' ||
          tableSchedType === 'interval' ||
          Boolean(cronExpr) ||
          (intervalSec !== null && intervalSec !== undefined && intervalSec > 0);
      } else {
        const rawSchedType = (getNullableString(taskRow, 'schedule_type') as TaskScheduleType | null) ?? 'once';
        cronExpr = getNullableString(taskRow, 'cron_expression');
        intervalSec = getNullableNumber(taskRow, 'interval_seconds');
        timezone = getNullableString(taskRow, 'timezone') ?? 'UTC';
        existingNextRunAt = getNullableString(taskRow, 'next_run_at');
        isRecurring =
          rawSchedType === 'cron' ||
          rawSchedType === 'interval' ||
          Boolean(cronExpr) ||
          (intervalSec !== null && intervalSec !== undefined && intervalSec > 0);
        if (isRecurring) {
          schedType = rawSchedType !== 'once' ? rawSchedType : (cronExpr ? 'cron' : 'interval');
        }
      }

      // Compute next_run for recurring tasks if not already advanced to the future
      let nextRunValue = existingNextRunAt;
      if (isRecurring) {
        if (!nextRunValue || new Date(nextRunValue).getTime() <= clock.getTime()) {
          nextRunValue = computeNextRun(
            {
              scheduleType: (schedType === 'cron' || schedType === 'interval') ? schedType : (cronExpr ? 'cron' : 'interval'),
              cronExpression: cronExpr,
              intervalSeconds: intervalSec,
              scheduledFor: existingNextRunAt,
              lastRunAt: scheduleLastRunAt,
              enabled: scheduleEnabled,
              pausedAt: schedulePausedAt,
              timezone,
            },
            clock
          );
        }
      }

      // For once tasks: final status is completed
      // For recurring tasks: task returns to 'pending' (schedulable for next recurrence), lease is cleared, claim_count is reset to 0
      const nextTaskStatus = isRecurring ? 'pending' : 'completed';

      const completeStmt = hasSched
        ? this.db.prepare(`
            UPDATE platform_tasks
            SET status = ?,
                result = ?,
                error = NULL,
                claimant_id = NULL,
                lease_expires_at = NULL,
                claim_count = CASE WHEN ? = 1 THEN 0 ELSE claim_count END,
                next_run_at = CASE WHEN ? = 1 THEN ? ELSE next_run_at END,
                updated_at = ?,
                completed_at = ?
            WHERE id = ?
              AND user_id = ?
              AND claimant_id = ?
              AND status IN ('claimed', 'running')
              AND lease_expires_at IS NOT NULL
              AND lease_expires_at >= ?
            RETURNING *
          `)
        : this.db.prepare(`
            UPDATE platform_tasks
            SET status = ?,
                result = ?,
                error = NULL,
                claimant_id = NULL,
                lease_expires_at = NULL,
                claim_count = CASE WHEN ? = 1 THEN 0 ELSE claim_count END,
                updated_at = ?,
                completed_at = ?
            WHERE id = ?
              AND user_id = ?
              AND claimant_id = ?
              AND status IN ('claimed', 'running')
              AND lease_expires_at IS NOT NULL
              AND lease_expires_at >= ?
            RETURNING *
          `);

      const params = hasSched
        ? [
            nextTaskStatus,
            resultStr,
            isRecurring ? 1 : 0,
            isRecurring ? 1 : 0,
            nextRunValue,
            nowIso,
            isRecurring ? null : nowIso,
            validId,
            this.userId,
            validClaimantId,
            nowIso,
          ]
        : [
            nextTaskStatus,
            resultStr,
            isRecurring ? 1 : 0,
            nowIso,
            isRecurring ? null : nowIso,
            validId,
            this.userId,
            validClaimantId,
            nowIso,
          ];

      const updatedRow = completeStmt.get(...params) as DbRow | undefined;

      if (updatedRow) {
        if (hasSched) {
          this.db.prepare(`
            UPDATE task_runs
            SET status = 'completed',
                completed_at = ?,
                delivery_id = ?,
                turn_id = ?,
                session_id = ?,
                prompt_tokens = ?,
                completion_tokens = ?,
                total_tokens = ?,
                updated_at = ?
            WHERE task_id = ? AND user_id = ?
              AND claimant_id = ?
              AND status IN ('claimed', 'running')
              ${runId ? 'AND id = ?' : ''}
          `).run(
            ...(runId
              ? [
                  nowIso,
                  validatedResult.messageId ?? null,
                  validatedResult.turnId ?? null,
                  validatedResult.sessionId ?? null,
                  tokenUsage?.promptTokens ?? 0,
                  tokenUsage?.completionTokens ?? 0,
                  tokenUsage?.totalTokens ?? 0,
                  nowIso,
                  validId,
                  this.userId,
                  validClaimantId,
                  runId,
                ]
              : [
                  nowIso,
                  validatedResult.messageId ?? null,
                  validatedResult.turnId ?? null,
                  validatedResult.sessionId ?? null,
                  tokenUsage?.promptTokens ?? 0,
                  tokenUsage?.completionTokens ?? 0,
                  tokenUsage?.totalTokens ?? 0,
                  nowIso,
                  validId,
                  this.userId,
                  validClaimantId,
                ])
          );

          if (isRecurring && nextRunValue) {
            this.db.prepare(`
              UPDATE task_schedules
              SET next_run_at = ?,
                  updated_at = ?
              WHERE task_id = ? AND user_id = ?
            `).run(nextRunValue, nowIso, validId, this.userId);
          }
        }

        const task = parsePlatformTaskRow(updatedRow);
        return this.attachScheduleAndRun(task)!;
      }

      // Check failure cause
      const st = String(taskRow.status);
      if (st === 'completed' || st === 'failed' || st === 'cancelled') {
        throw new TaskAlreadyCompletedError(validId);
      }
      if (taskRow.claimant_id !== validClaimantId) {
        throw new TaskAlreadyClaimedError(validId, String(taskRow.claimant_id || 'unknown'));
      }
      if (!taskRow.lease_expires_at || new Date(String(taskRow.lease_expires_at)).getTime() < clock.getTime()) {
        throw new TaskLeaseExpiredError(validId);
      }

      throw new TaskAlreadyCompletedError(validId);
    });
  }

  async fail(
    id: string,
    claimantId: string,
    error: string,
    retryable?: boolean,
    runId?: string,
    errorCode?: string,
    now?: Date | string
  ): Promise<Task> {
    const validId = validateTaskId(id);
    const validClaimantId = validateClaimantId(claimantId);

    const clock = now ? (typeof now === 'string' ? new Date(now) : now) : new Date();
    const nowIso = clock.toISOString();
    const isRetryableInt = retryable === false ? 0 : 1;
    const hasSched = this.hasScheduleSchema();

    return withImmediateTransactionSync(this.db, () => {
      const taskRow = this.db.prepare('SELECT * FROM platform_tasks WHERE id = ? AND user_id = ?').get(validId, this.userId) as DbRow | undefined;
      if (!taskRow) {
        throw new TaskNotFoundError(validId);
      }

      let isRecurring = false;
      let schedType: TaskScheduleType = 'once';
      let cronExpr: string | null = null;
      let intervalSec: number | null = null;
      let timezone = 'UTC';
      let scheduleEnabled = true;
      let schedulePausedAt: string | null = null;
      let scheduleLastRunAt: string | null = null;
      let existingNextRunAt: string | null = null;
      let schedRow: DbRow | undefined;

      if (hasSched) {
        schedRow = this.db.prepare('SELECT * FROM task_schedules WHERE task_id = ? AND user_id = ?').get(validId, this.userId) as DbRow | undefined;
        const rawSchedType = (getNullableString(taskRow, 'schedule_type') as TaskScheduleType | null) ?? 'once';
        const tableSchedType = schedRow ? (getNullableString(schedRow, 'schedule_type') as TaskScheduleType | null) : null;
        schedType = tableSchedType ?? rawSchedType;
        cronExpr = schedRow ? getNullableString(schedRow, 'cron_expression') : getNullableString(taskRow, 'cron_expression');
        intervalSec = schedRow ? getNullableNumber(schedRow, 'interval_seconds') : getNullableNumber(taskRow, 'interval_seconds');
        timezone = (schedRow ? getNullableString(schedRow, 'timezone') : null) ?? getNullableString(taskRow, 'timezone') ?? 'UTC';
        scheduleEnabled = schedRow ? getNumber(schedRow, 'enabled') === 1 : true;
        schedulePausedAt = schedRow ? getNullableString(schedRow, 'paused_at') : null;
        scheduleLastRunAt = schedRow ? getNullableString(schedRow, 'last_run_at') : null;
        existingNextRunAt = (schedRow ? getNullableString(schedRow, 'next_run_at') : null) ?? getNullableString(taskRow, 'next_run_at');
        isRecurring =
          rawSchedType === 'cron' ||
          rawSchedType === 'interval' ||
          tableSchedType === 'cron' ||
          tableSchedType === 'interval' ||
          Boolean(cronExpr) ||
          (intervalSec !== null && intervalSec !== undefined && intervalSec > 0);
      } else {
        const rawSchedType = (getNullableString(taskRow, 'schedule_type') as TaskScheduleType | null) ?? 'once';
        cronExpr = getNullableString(taskRow, 'cron_expression');
        intervalSec = getNullableNumber(taskRow, 'interval_seconds');
        timezone = getNullableString(taskRow, 'timezone') ?? 'UTC';
        existingNextRunAt = getNullableString(taskRow, 'next_run_at');
        isRecurring =
          rawSchedType === 'cron' ||
          rawSchedType === 'interval' ||
          Boolean(cronExpr) ||
          (intervalSec !== null && intervalSec !== undefined && intervalSec > 0);
        if (isRecurring) {
          schedType = rawSchedType !== 'once' ? rawSchedType : (cronExpr ? 'cron' : 'interval');
        }
      }

      // Compute next_run for recurring tasks if not already advanced to the future
      let nextRunValue = existingNextRunAt;
      if (isRecurring) {
        if (!nextRunValue || new Date(nextRunValue).getTime() <= clock.getTime()) {
          nextRunValue = computeNextRun(
            {
              scheduleType: (schedType === 'cron' || schedType === 'interval') ? schedType : (cronExpr ? 'cron' : 'interval'),
              cronExpression: cronExpr,
              intervalSeconds: intervalSec,
              scheduledFor: existingNextRunAt,
              lastRunAt: scheduleLastRunAt,
              enabled: scheduleEnabled,
              pausedAt: schedulePausedAt,
              timezone,
            },
            clock
          );
        }
      }

      // For recurring tasks: status must return to 'pending' (never failed), claim_count reset to 0
      // For once tasks: status becomes failed if non-retryable or retries exhausted
      const nextTaskStatus = isRecurring
        ? 'pending'
        : (isRetryableInt === 0 || Number(taskRow.claim_count) >= Number(taskRow.max_retries)) ? 'failed' : 'pending';

      const failStmt = hasSched
        ? this.db.prepare(`
            UPDATE platform_tasks
            SET status = ?,
                claimant_id = NULL,
                lease_expires_at = NULL,
                error = ?,
                claim_count = CASE WHEN ? = 1 THEN 0 ELSE claim_count END,
                next_run_at = CASE WHEN ? = 1 THEN ? ELSE next_run_at END,
                updated_at = ?,
                completed_at = CASE
                  WHEN ? = 1 THEN NULL
                  WHEN (? = 0 OR claim_count >= max_retries) THEN ?
                  ELSE NULL
                END
            WHERE id = ?
              AND user_id = ?
              AND claimant_id = ?
              AND status IN ('claimed', 'running')
              AND lease_expires_at IS NOT NULL
              AND lease_expires_at >= ?
            RETURNING *
          `)
        : this.db.prepare(`
            UPDATE platform_tasks
            SET status = ?,
                claimant_id = NULL,
                lease_expires_at = NULL,
                error = ?,
                claim_count = CASE WHEN ? = 1 THEN 0 ELSE claim_count END,
                updated_at = ?,
                completed_at = CASE
                  WHEN ? = 1 THEN NULL
                  WHEN (? = 0 OR claim_count >= max_retries) THEN ?
                  ELSE NULL
                END
            WHERE id = ?
              AND user_id = ?
              AND claimant_id = ?
              AND status IN ('claimed', 'running')
              AND lease_expires_at IS NOT NULL
              AND lease_expires_at >= ?
            RETURNING *
          `);

      const params = hasSched
        ? [
            nextTaskStatus,
            error,
            isRecurring ? 1 : 0,
            isRecurring ? 1 : 0,
            nextRunValue,
            nowIso,
            isRecurring ? 1 : 0,
            isRetryableInt,
            nowIso,
            validId,
            this.userId,
            validClaimantId,
            nowIso,
          ]
        : [
            nextTaskStatus,
            error,
            isRecurring ? 1 : 0,
            nowIso,
            isRecurring ? 1 : 0,
            isRetryableInt,
            nowIso,
            validId,
            this.userId,
            validClaimantId,
            nowIso,
          ];

      const updatedRow = failStmt.get(...params) as DbRow | undefined;

      if (updatedRow) {
        if (hasSched) {
          this.db.prepare(`
            UPDATE task_runs
            SET status = 'failed',
                completed_at = ?,
                error_code = ?,
                error = ?,
                updated_at = ?
            WHERE task_id = ? AND user_id = ?
              AND claimant_id = ?
              AND status IN ('claimed', 'running')
              ${runId ? 'AND id = ?' : ''}
          `).run(
            ...(runId
              ? [nowIso, errorCode ?? TASK_PROTOCOL_ERROR_CODES.EXECUTION_FAILED, error, nowIso, validId, this.userId, validClaimantId, runId]
              : [nowIso, errorCode ?? TASK_PROTOCOL_ERROR_CODES.EXECUTION_FAILED, error, nowIso, validId, this.userId, validClaimantId])
          );

          if (isRecurring && nextRunValue) {
            this.db.prepare(`
              UPDATE task_schedules
              SET next_run_at = ?,
                  updated_at = ?
              WHERE task_id = ? AND user_id = ?
            `).run(nextRunValue, nowIso, validId, this.userId);
          }
        }

        const task = parsePlatformTaskRow(updatedRow);
        return this.attachScheduleAndRun(task)!;
      }

      // Check exact error
      const st = String(taskRow.status);
      if (st === 'completed' || st === 'failed' || st === 'cancelled') {
        throw new TaskAlreadyCompletedError(validId);
      }
      if (taskRow.claimant_id !== validClaimantId) {
        throw new TaskAlreadyClaimedError(validId, String(taskRow.claimant_id || 'unknown'));
      }
      if (!taskRow.lease_expires_at || new Date(String(taskRow.lease_expires_at)).getTime() < clock.getTime()) {
        throw new TaskLeaseExpiredError(validId);
      }

      throw new TaskAlreadyCompletedError(validId);
    });
  }

  async cancel(id: string): Promise<Task> {
    const validId = validateTaskId(id);
    const now = new Date().toISOString();
    const hasSched = this.hasScheduleSchema();

    return withImmediateTransactionSync(this.db, () => {
      const cancelStmt = this.db.prepare(`
        UPDATE platform_tasks
        SET status = 'cancelled',
            error = ?,
            claimant_id = NULL,
            lease_expires_at = NULL,
            updated_at = ?,
            completed_at = ?
        WHERE id = ?
          AND user_id = ?
          AND status NOT IN ('completed', 'failed', 'cancelled')
        RETURNING *
      `);

      const updatedRow = cancelStmt.get(
        TASK_PROTOCOL_ERROR_CODES.CANCELLED,
        now,
        now,
        validId,
        this.userId
      ) as DbRow | undefined;

      if (hasSched) {
        this.db.prepare(`
          UPDATE task_schedules
          SET enabled = 0,
              paused_at = ?,
              updated_at = ?
          WHERE task_id = ? AND user_id = ?
        `).run(now, now, validId, this.userId);

        this.db.prepare(`
          UPDATE task_runs
          SET status = 'cancelled',
              error_code = ?,
              error = ?,
              completed_at = ?,
              updated_at = ?
          WHERE task_id = ? AND user_id = ?
            AND status IN ('pending', 'claimed', 'running')
        `).run(TASK_PROTOCOL_ERROR_CODES.CANCELLED, TASK_PROTOCOL_ERROR_CODES.CANCELLED, now, now, validId, this.userId);
      }

      if (updatedRow) {
        const task = parsePlatformTaskRow(updatedRow);
        return this.attachScheduleAndRun(task)!;
      }

      const existing = this.db.prepare('SELECT * FROM platform_tasks WHERE id = ? AND user_id = ?').get(validId, this.userId) as DbRow | undefined;
      if (!existing) {
        throw new TaskNotFoundError(validId);
      }
      const st = String(existing.status);
      if (st === 'completed' || st === 'failed' || st === 'cancelled') {
        throw new TaskAlreadyCompletedError(validId);
      }
      const task = parsePlatformTaskRow(existing);
      return this.attachScheduleAndRun(task)!;
    });
  }

  async delete(id: string): Promise<boolean> {
    const validId = validateTaskId(id);

    return withImmediateTransactionSync(this.db, () => {
      // 1. 查询当前任务
      const taskRow = this.db
        .prepare('SELECT id, status FROM platform_tasks WHERE id = ? AND user_id = ?')
        .get(validId, this.userId) as DbRow | undefined;

      if (!taskRow) {
        throw new TaskNotFoundError(validId);
      }

      const status = String(taskRow.status);
      if (status === 'running' || status === 'claimed') {
        throw new TaskConflictError(validId, `Cannot delete task ${validId} while in status "${status}"`);
      }

      // 2. 双重检查：确保 task_runs 中没有活跃执行（running 或 claimed）
      if (this.hasScheduleSchema()) {
        const activeRun = this.db
          .prepare(
            `SELECT id FROM task_runs
             WHERE task_id = ? AND user_id = ? AND status IN ('running', 'claimed')
             LIMIT 1`
          )
          .get(validId, this.userId);
        if (activeRun) {
          throw new TaskConflictError(validId, `Task ${validId} has an active execution run`);
        }
      }

      // 3. 执行删除（外键 ON DELETE CASCADE 自动联动清理 task_schedules, task_runs, task_notification_*）
      const deleteStmt = this.db.prepare(
        'DELETE FROM platform_tasks WHERE id = ? AND user_id = ?'
      );
      const res = deleteStmt.run(validId, this.userId);
      return res.changes > 0;
    });
  }

  async pause(id: string): Promise<Task> {
    const validId = validateTaskId(id);
    const now = new Date().toISOString();

    return withImmediateTransactionSync(this.db, () => {
      const taskRow = this.db.prepare('SELECT * FROM platform_tasks WHERE id = ? AND user_id = ?').get(validId, this.userId) as DbRow | undefined;
      if (!taskRow) {
        throw new TaskNotFoundError(validId);
      }

      if (this.hasScheduleSchema()) {
        this.db.prepare(`
          UPDATE task_schedules
          SET enabled = 0,
              paused_at = ?,
              updated_at = ?
          WHERE task_id = ? AND user_id = ?
        `).run(now, now, validId, this.userId);
      }

      this.db.prepare(`
        UPDATE platform_tasks
        SET updated_at = ?
        WHERE id = ? AND user_id = ?
      `).run(now, validId, this.userId);

      const refreshed = this.db.prepare('SELECT * FROM platform_tasks WHERE id = ? AND user_id = ?').get(validId, this.userId) as DbRow;
      const task = parsePlatformTaskRow(refreshed);
      return this.attachScheduleAndRun(task)!;
    });
  }

  async resume(id: string, now?: Date | string): Promise<Task> {
    const validId = validateTaskId(id);
    const clock = now ? (typeof now === 'string' ? new Date(now) : now) : new Date();
    const nowIso = clock.toISOString();

    return withImmediateTransactionSync(this.db, () => {
      const taskRow = this.db.prepare('SELECT * FROM platform_tasks WHERE id = ? AND user_id = ?').get(validId, this.userId) as DbRow | undefined;
      if (!taskRow) {
        throw new TaskNotFoundError(validId);
      }

      if (this.hasScheduleSchema()) {
        const schedRow = this.db.prepare('SELECT * FROM task_schedules WHERE task_id = ? AND user_id = ?').get(validId, this.userId) as DbRow | undefined;
        const scheduleType =
          (schedRow ? (getNullableString(schedRow, 'schedule_type') as TaskScheduleType | null) : null) ??
          ((getString(taskRow, 'schedule_type') as TaskScheduleType) ?? 'once');
        const cronExpr =
          (schedRow ? getNullableString(schedRow, 'cron_expression') : null) ??
          getNullableString(taskRow, 'cron_expression');
        const intervalSec =
          (schedRow ? getNullableNumber(schedRow, 'interval_seconds') : null) ??
          getNullableNumber(taskRow, 'interval_seconds');
        const dueDate = getNullableString(taskRow, 'due_date');
        const existingNextRunAt =
          (schedRow ? getNullableString(schedRow, 'next_run_at') : null) ??
          getNullableString(taskRow, 'next_run_at');
        const lastRunAt = schedRow ? getNullableString(schedRow, 'last_run_at') : null;
        const timezone =
          (schedRow ? getNullableString(schedRow, 'timezone') : null) ??
          getNullableString(taskRow, 'timezone') ??
          'UTC';

        const nextRunAt = computeNextRun(
          {
            scheduleType,
            cronExpression: cronExpr,
            intervalSeconds: intervalSec,
            dueDate,
            scheduledFor: existingNextRunAt,
            lastRunAt,
            enabled: true,
            timezone,
          },
          clock
        );

        this.db.prepare(`
          UPDATE task_schedules
          SET enabled = 1,
              paused_at = NULL,
              next_run_at = ?,
              updated_at = ?
          WHERE task_id = ? AND user_id = ?
        `).run(nextRunAt, nowIso, validId, this.userId);

        this.db.prepare(`
          UPDATE platform_tasks
          SET status = 'pending',
              claimant_id = NULL,
              lease_expires_at = NULL,
              claim_count = 0,
              completed_at = NULL,
              next_run_at = ?,
              updated_at = ?
          WHERE id = ? AND user_id = ?
        `).run(nextRunAt, nowIso, validId, this.userId);
      } else {
        this.db.prepare(`
          UPDATE platform_tasks
          SET status = 'pending',
              claimant_id = NULL,
              lease_expires_at = NULL,
              claim_count = 0,
              completed_at = NULL,
              updated_at = ?
          WHERE id = ? AND user_id = ?
        `).run(nowIso, validId, this.userId);
      }

      const refreshed = this.db.prepare('SELECT * FROM platform_tasks WHERE id = ? AND user_id = ?').get(validId, this.userId) as DbRow;
      const task = parsePlatformTaskRow(refreshed);
      return this.attachScheduleAndRun(task)!;
    });
  }

  async recoverExpiredLeases(nowIso?: string): Promise<TaskRecoveryResult> {
    const currentTime = nowIso ?? new Date().toISOString();
    const hasSched = this.hasScheduleSchema();

    return withImmediateTransactionSync(this.db, () => {
      const expiredQuery = hasSched
        ? `
          SELECT t.id, t.user_id, t.claim_count, t.max_retries, t.status,
                 t.schedule_type, t.cron_expression, t.interval_seconds, t.next_run_at, t.timezone,
                 s.schedule_type as s_schedule_type, s.cron_expression as s_cron_expression,
                 s.interval_seconds as s_interval_seconds, s.next_run_at as s_next_run_at,
                 s.last_run_at as s_last_run_at,
                 s.timezone as s_timezone, s.enabled as s_enabled, s.paused_at as s_paused_at
          FROM platform_tasks t
          LEFT JOIN task_schedules s ON t.id = s.task_id
          WHERE t.user_id = ?
            AND (t.status = 'claimed' OR t.status = 'running')
            AND t.lease_expires_at IS NOT NULL
            AND t.lease_expires_at <= ?
        `
        : `
          SELECT t.id, t.user_id, t.claim_count, t.max_retries, t.status,
                 NULL as schedule_type, NULL as cron_expression, NULL as interval_seconds, NULL as next_run_at, NULL as timezone,
                 NULL as s_schedule_type, NULL as s_cron_expression,
                 NULL as s_interval_seconds, NULL as s_next_run_at,
                 NULL as s_last_run_at,
                 NULL as s_timezone, NULL as s_enabled, NULL as s_paused_at
          FROM platform_tasks t
          WHERE t.user_id = ?
            AND (t.status = 'claimed' OR t.status = 'running')
            AND t.lease_expires_at IS NOT NULL
            AND t.lease_expires_at <= ?
        `;

      const expiredTasks = this.db.prepare(expiredQuery).all(this.userId, currentTime) as any[];

      const retriedIds: string[] = [];
      const failedIds: string[] = [];
      const allTaskIds: string[] = [];

      for (const t of expiredTasks) {
        allTaskIds.push(t.id);
        const schedType = (t.s_schedule_type as string) || (t.schedule_type as string) || 'once';
        const cronExpr = t.s_cron_expression || t.cron_expression;
        const intervalSec = t.s_interval_seconds ?? t.interval_seconds;
        const isRecurring =
          schedType === 'cron' ||
          schedType === 'interval' ||
          Boolean(cronExpr) ||
          (intervalSec !== null && intervalSec !== undefined && intervalSec > 0);

        if (isRecurring) {
          // Recurring tasks must NEVER end in terminal 'failed' status!
          // Record failed run, reset claim_count to 0, compute next_run, return to pending
          let nextRun = t.s_next_run_at || t.next_run_at;
          if (!nextRun || new Date(nextRun).getTime() <= new Date(currentTime).getTime()) {
            nextRun = computeNextRun(
              {
                scheduleType: (schedType === 'cron' || schedType === 'interval') ? schedType : (cronExpr ? 'cron' : 'interval'),
                cronExpression: cronExpr,
                intervalSeconds: intervalSec,
                scheduledFor: nextRun,
                lastRunAt: t.s_last_run_at ?? null,
                enabled: t.s_enabled !== null && t.s_enabled !== undefined ? t.s_enabled !== 0 : true,
                pausedAt: t.s_paused_at,
                timezone: t.s_timezone || t.timezone || 'UTC',
              },
              new Date(currentTime)
            );
          }

          if (hasSched) {
            this.db.prepare(`
              UPDATE platform_tasks
              SET status = 'pending',
                  claimant_id = NULL,
                  lease_expires_at = NULL,
                  claim_count = 0,
                  completed_at = NULL,
                  error = 'Task lease expired',
                  next_run_at = ?,
                  updated_at = ?
              WHERE id = ? AND user_id = ?
            `).run(nextRun, currentTime, t.id, this.userId);

            try {
              this.db.prepare(`
                UPDATE task_schedules
                SET next_run_at = ?,
                    updated_at = ?
                WHERE task_id = ? AND user_id = ?
              `).run(nextRun, currentTime, t.id, this.userId);
            } catch {
              // Ignore
            }
          } else {
            this.db.prepare(`
              UPDATE platform_tasks
              SET status = 'pending',
                  claimant_id = NULL,
                  lease_expires_at = NULL,
                  claim_count = 0,
                  completed_at = NULL,
                  error = 'Task lease expired',
                  updated_at = ?
              WHERE id = ? AND user_id = ?
            `).run(currentTime, t.id, this.userId);
          }

          retriedIds.push(t.id);
        } else if (t.claim_count >= t.max_retries) {
          this.db.prepare(`
            UPDATE platform_tasks
            SET status = 'failed',
                lease_expires_at = NULL,
                updated_at = ?,
                completed_at = ?,
                error = 'Task lease expired: max retries exhausted'
            WHERE id = ? AND user_id = ?
          `).run(currentTime, currentTime, t.id, this.userId);

          failedIds.push(t.id);
        } else {
          this.db.prepare(`
            UPDATE platform_tasks
            SET status = 'pending',
                claimant_id = NULL,
                lease_expires_at = NULL,
                updated_at = ?
            WHERE id = ? AND user_id = ?
          `).run(currentTime, t.id, this.userId);

          retriedIds.push(t.id);
        }
      }

      if (hasSched) {
        this.db.prepare(`
          UPDATE task_runs
          SET status = 'failed',
              error_code = ?,
              error = 'Execution lease expired',
              completed_at = ?,
              updated_at = ?
          WHERE user_id = ?
            AND status IN ('claimed', 'running')
            AND lease_expires_at IS NOT NULL
            AND lease_expires_at <= ?
        `).run(TASK_PROTOCOL_ERROR_CODES.LEASE_EXPIRED, currentTime, currentTime, this.userId, currentTime);
      }

      return {
        recoveredCount: allTaskIds.length,
        taskIds: allTaskIds,
        retriedIds,
        failedIds,
      };
    });
  }

  async list(options?: TaskQueryOptions): Promise<Task[]> {
    let sql = 'SELECT * FROM platform_tasks WHERE user_id = ?';
    const params: DbParam[] = [this.userId];

    if (options?.status) {
      const statuses = Array.isArray(options.status) ? options.status : [options.status];
      sql += ` AND status IN (${statuses.map(() => '?').join(', ')})`;
      params.push(...statuses);
    }
    if (options?.assignee) {
      sql += ' AND assignee = ?';
      params.push(options.assignee);
    }
    if (options?.priority) {
      sql += ' AND priority = ?';
      params.push(options.priority);
    }
    if (options?.scheduleType && this.hasScheduleSchema()) {
      sql += ' AND schedule_type = ?';
      params.push(options.scheduleType);
    }

    sql += ' ORDER BY created_at DESC';

    if (options?.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(options.limit);
      if (options?.offset !== undefined) {
        sql += ' OFFSET ?';
        params.push(options.offset);
      }
    }

    const stmt = this.db.prepare(sql);
    const tasks = queryAll(stmt, parsePlatformTaskRow, ...params);
    return tasks.map((t) => this.attachScheduleAndRun(t)!);
  }

  async getSchedule(taskId: string): Promise<TaskSchedule | null> {
    if (!this.hasScheduleSchema()) return null;
    const validTaskId = validateTaskId(taskId);
    const stmt = this.db.prepare('SELECT * FROM task_schedules WHERE task_id = ? AND user_id = ?');
    return queryOne(stmt, parseTaskScheduleRow, validTaskId, this.userId);
  }

  async listRuns(taskId: string, options?: TaskRunQueryOptions): Promise<TaskRunsListResult> {
    if (!this.hasScheduleSchema()) {
      return { items: [], total: 0, limit: options?.limit ?? 50, offset: options?.offset ?? 0 };
    }
    const validTaskId = validateTaskId(taskId);
    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;

    let countSql = 'SELECT COUNT(*) as total FROM task_runs WHERE task_id = ? AND user_id = ?';
    const countParams: DbParam[] = [validTaskId, this.userId];

    let listSql = 'SELECT * FROM task_runs WHERE task_id = ? AND user_id = ?';
    const listParams: DbParam[] = [validTaskId, this.userId];

    if (options?.status) {
      const statuses = Array.isArray(options.status) ? options.status : [options.status];
      const placeholders = statuses.map(() => '?').join(', ');
      countSql += ` AND status IN (${placeholders})`;
      countParams.push(...statuses);
      listSql += ` AND status IN (${placeholders})`;
      listParams.push(...statuses);
    }

    listSql += ' ORDER BY attempt_number DESC, created_at DESC LIMIT ? OFFSET ?';
    listParams.push(limit, offset);

    const countRow = this.db.prepare(countSql).get(...countParams) as { total: number } | undefined;
    const total = countRow ? Number(countRow.total) : 0;

    const listStmt = this.db.prepare(listSql);
    const items = queryAll(listStmt, parseTaskRunRow, ...listParams);

    return {
      items,
      total,
      limit,
      offset,
    };
  }

  async getRun(runId: string): Promise<TaskRun | null> {
    if (!this.hasScheduleSchema()) return null;
    const validRunId = validateRunId(runId);
    const stmt = this.db.prepare('SELECT * FROM task_runs WHERE id = ? AND user_id = ?');
    return queryOne(stmt, parseTaskRunRow, validRunId, this.userId);
  }

  async createManualRun(
    taskId: string,
    claimantId: string = 'manual_trigger',
    leaseDurationMs: number = 60_000,
    now?: Date | string
  ): Promise<{ task: Task; run: TaskRun }> {
    const validTaskId = validateTaskId(taskId);
    const clock = now ? (typeof now === 'string' ? new Date(now) : now) : new Date();
    const nowIso = clock.toISOString();
    const leaseExpiresAt = new Date(clock.getTime() + leaseDurationMs).toISOString();

    return withImmediateTransactionSync(this.db, () => {
      const taskRow = this.db.prepare('SELECT * FROM platform_tasks WHERE id = ? AND user_id = ?').get(validTaskId, this.userId) as DbRow | undefined;
      if (!taskRow) {
        throw new TaskNotFoundError(validTaskId);
      }

      const hasSched = this.hasScheduleSchema();
      let schedRow: DbRow | undefined;
      let attemptNumber = 1;
      const runId = generateRunId();

      if (hasSched) {
        schedRow = this.db.prepare('SELECT * FROM task_schedules WHERE task_id = ? AND user_id = ?').get(validTaskId, this.userId) as DbRow | undefined;
      }

      const rawSchedType = (getString(taskRow, 'schedule_type') as TaskScheduleType) ?? 'once';
      const tableSchedType = schedRow ? getNullableString(schedRow, 'schedule_type') : null;
      const cronExpr = schedRow ? getNullableString(schedRow, 'cron_expression') : getNullableString(taskRow, 'cron_expression');
      const intervalSec = schedRow ? getNullableNumber(schedRow, 'interval_seconds') : getNullableNumber(taskRow, 'interval_seconds');
      const isRecurring =
        rawSchedType === 'cron' ||
        rawSchedType === 'interval' ||
        tableSchedType === 'cron' ||
        tableSchedType === 'interval' ||
        Boolean(cronExpr) ||
        (intervalSec !== null && intervalSec !== undefined && intervalSec > 0);

      const taskStatus = String(taskRow.status);

      if (taskStatus === 'cancelled') {
        throw new TaskAlreadyCompletedError(validTaskId);
      }

      if (!isRecurring && (taskStatus === 'completed' || taskStatus === 'failed')) {
        throw new TaskAlreadyCompletedError(validTaskId);
      }

      const leaseExp = taskRow.lease_expires_at ? String(taskRow.lease_expires_at) : null;
      const isLeaseActive = leaseExp && new Date(leaseExp).getTime() > clock.getTime();
      if ((taskStatus === 'claimed' || taskStatus === 'running') && isLeaseActive) {
        throw new TaskAlreadyClaimedError(validTaskId, String(taskRow.claimant_id || 'unknown'));
      }

      if (hasSched) {
        const activeRun = this.db.prepare(`
          SELECT id, claimant_id FROM task_runs
          WHERE task_id = ? AND user_id = ?
            AND status IN ('claimed', 'running')
            AND lease_expires_at IS NOT NULL
            AND lease_expires_at > ?
          LIMIT 1
        `).get(validTaskId, this.userId, nowIso) as DbRow | undefined;
        if (activeRun) {
          throw new TaskAlreadyClaimedError(validTaskId, String(activeRun.claimant_id || taskRow.claimant_id || 'unknown'));
        }

        const countRow = this.db.prepare('SELECT COUNT(*) as count FROM task_runs WHERE task_id = ? AND user_id = ?').get(validTaskId, this.userId) as { count: number };
        attemptNumber = (countRow ? Number(countRow.count) : 0) + 1;

        this.db.prepare(`
          INSERT INTO task_runs (
            id, task_id, schedule_id, user_id, attempt_number, status, claimant_id,
            lease_expires_at, scheduled_for, started_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'claimed', ?, ?, ?, ?, ?, ?)
        `).run(
          runId,
          validTaskId,
          schedRow ? getString(schedRow, 'id') : null,
          this.userId,
          attemptNumber,
          claimantId,
          leaseExpiresAt,
          nowIso,
          nowIso,
          nowIso,
          nowIso
        );
      }

      this.db.prepare(`
        UPDATE platform_tasks
        SET status = 'claimed',
            claimant_id = ?,
            lease_expires_at = ?,
            lease_duration_ms = ?,
            claim_count = claim_count + 1,
            updated_at = ?
        WHERE id = ? AND user_id = ?
      `).run(claimantId, leaseExpiresAt, leaseDurationMs, nowIso, validTaskId, this.userId);

      const refreshedTaskRow = this.db.prepare('SELECT * FROM platform_tasks WHERE id = ? AND user_id = ?').get(validTaskId, this.userId) as DbRow;
      const task = parsePlatformTaskRow(refreshedTaskRow);

      let run: TaskRun;
      if (hasSched) {
        const refreshedRunRow = this.db.prepare('SELECT * FROM task_runs WHERE id = ? AND user_id = ?').get(runId, this.userId) as DbRow;
        run = parseTaskRunRow(refreshedRunRow);
      } else {
        run = {
          id: runId,
          taskId: validTaskId,
          userId: this.userId,
          attemptNumber: 1,
          status: 'claimed',
          claimantId,
          leaseExpiresAt,
          scheduledFor: nowIso,
          startedAt: nowIso,
          completedAt: null,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
      }

      return {
        task: this.attachScheduleAndRun(task)!,
        run,
      };
    });
  }
}
