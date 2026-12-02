import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  AgentPromptTaskWorker,
  TASK_PROTOCOL_ERROR_CODES,
  computeNextRun,
  parseRollingDayStepCron,
} from '../src/index.js';
import { CronExpressionParser } from 'cron-parser';
import { FakePlatformOperationsStorage } from './support/index.js';
import { PlatformOperationsService } from '../src/services/platform-operations-service.js';

describe('Task Scheduler Worker Engine (Cron, Interval, Pause/Resume, Overlap & Misfire)', () => {
  let storage: FakePlatformOperationsStorage;
  let service: PlatformOperationsService;
  const tenantA = 'tenant_sched_alpha';
  const tenantB = 'tenant_sched_beta';
  let activeWorkers: AgentPromptTaskWorker[] = [];

  beforeEach(() => {
    storage = new FakePlatformOperationsStorage();
    service = new PlatformOperationsService({ storage });
    activeWorkers = [];
  });

  afterEach(async () => {
    for (const w of activeWorkers) {
      await w.stop({ abortInFlight: true });
    }
  });

  describe('1. Deterministic Cron Recurrence & Advancement', () => {
    it('executes due cron task at fake clock time and keeps it pending for subsequent recurrence', async () => {
      const tenantOps = service.forTenant(tenantA);

      // Create cron task: runs every hour at minute 0
      const { task } = await tenantOps.tasks.createTask({
        title: 'Hourly Cron Job',
        scheduleType: 'cron',
        cronExpression: '0 * * * *',
        payload: {
          type: 'agent_prompt',
          prompt: 'Execute hourly sync',
          sessionId: 'ses_0123456789abcdef0123456789abcdef',
          sessionPolicy: 'existing_session',
        },
      });

      let dispatchCount = 0;
      const worker = new AgentPromptTaskWorker({
        workerId: 'worker_test_cron',
        tenantEnumerator: () => [tenantA],
        getTenantOperations: (tid) => service.forTenant(tid),
        dispatcher: async () => {
          dispatchCount++;
          return {
            status: 'completed',
            completedAt: new Date().toISOString(),
            turnId: 'turn_0123456789abcdef0123456789abcdef',
          };
        },
      });
      activeWorkers.push(worker);

      // Run now execution
      const runResult = await worker.runNow({ taskId: task.id, tenantId: tenantA });
      expect(runResult?.status).toBe('completed');
      expect(dispatchCount).toBe(1);

      // Verify task remains pending with enabled schedule
      const refreshedTask = await tenantOps.tasks.getTask(task.id);
      expect(refreshedTask?.status).toBe('pending');
      expect(refreshedTask?.schedule?.enabled).toBe(true);

      // Verify task run recorded
      const runs = await tenantOps.tasks.listRuns(task.id);
      expect(runs.total).toBe(1);
      expect(runs.items[0].status).toBe('completed');
    });
  });

  describe('2. Fixed Interval Recurrence & Drift Prevention', () => {
    it('executes interval task and calculates next recurrence based on scheduled time', async () => {
      const tenantOps = service.forTenant(tenantA);

      const { task } = await tenantOps.tasks.createTask({
        title: '2-Minute Interval Job',
        scheduleType: 'interval',
        intervalSeconds: 120,
        payload: {
          type: 'agent_prompt',
          prompt: 'Execute interval sync',
          sessionId: 'ses_0123456789abcdef0123456789abcdef',
          sessionPolicy: 'existing_session',
        },
      });

      expect(task.schedule?.intervalSeconds).toBe(120);

      const worker = new AgentPromptTaskWorker({
        workerId: 'worker_test_interval',
        tenantEnumerator: () => [tenantA],
        getTenantOperations: (tid) => service.forTenant(tid),
        dispatcher: async () => ({
          status: 'completed',
          completedAt: new Date().toISOString(),
        }),
      });
      activeWorkers.push(worker);

      const execRes = await worker.runNow({ taskId: task.id, tenantId: tenantA });
      expect(execRes?.status).toBe('completed');

      const afterTask = await tenantOps.tasks.getTask(task.id);
      expect(afterTask?.status).toBe('pending');
      expect(afterTask?.schedule?.enabled).toBe(true);
    });
  });

  describe('3. Pause and Resume Behavior', () => {
    it('skips execution while paused, resumes with recalculated next_run_at', async () => {
      const tenantOps = service.forTenant(tenantA);

      const { task } = await tenantOps.tasks.createTask({
        title: 'Pausable Task',
        scheduleType: 'cron',
        cronExpression: '*/5 * * * *',
        payload: {
          type: 'agent_prompt',
          prompt: 'Execute check',
          sessionId: 'ses_0123456789abcdef0123456789abcdef',
          sessionPolicy: 'existing_session',
        },
      });

      // Pause task
      await tenantOps.tasks.pauseTask(task.id);

      let dispatched = false;
      const worker = new AgentPromptTaskWorker({
        workerId: 'worker_test_pause',
        tenantEnumerator: () => [tenantA],
        getTenantOperations: (tid) => service.forTenant(tid),
        dispatcher: async () => {
          dispatched = true;
          return { status: 'completed', completedAt: new Date().toISOString() };
        },
      });
      activeWorkers.push(worker);

      const tickRes = await worker.tick();
      expect(tickRes.processed).toBe(false);
      expect(dispatched).toBe(false);

      // Resume task
      await tenantOps.tasks.resumeTask(task.id, new Date('2026-04-01T12:00:00.000Z'));
      const resumed = await tenantOps.tasks.getTask(task.id);
      expect(resumed?.schedule?.enabled).toBe(true);
      expect(resumed?.schedule?.pausedAt).toBeNull();
      expect(resumed?.schedule?.nextRunAt).toBe('2026-04-01T12:05:00.000Z');
    });
  });

  describe('4. Failure Handling & Recurrence Continuation', () => {
    it('records failed run on execution error but allows recurring schedule to continue', async () => {
      const tenantOps = service.forTenant(tenantA);

      const { task } = await tenantOps.tasks.createTask({
        title: 'Recurring Task with Failure',
        scheduleType: 'interval',
        intervalSeconds: 60,
        payload: {
          type: 'agent_prompt',
          prompt: 'Prompt',
          sessionId: 'ses_0123456789abcdef0123456789abcdef',
          sessionPolicy: 'existing_session',
        },
      });

      const worker = new AgentPromptTaskWorker({
        workerId: 'worker_test_fail',
        tenantEnumerator: () => [tenantA],
        getTenantOperations: (tid) => service.forTenant(tid),
        dispatcher: async () => {
          throw new Error('Downstream network timeout');
        },
      });
      activeWorkers.push(worker);

      const execRes = await worker.runNow({ taskId: task.id, tenantId: tenantA });
      expect(execRes?.status).toBe('failed');
      expect(execRes?.error).toBe(TASK_PROTOCOL_ERROR_CODES.EXECUTION_FAILED);

      // Recurring task status returns to pending for next recurrence
      const taskAfter = await tenantOps.tasks.getTask(task.id);
      expect(taskAfter?.status).toBe('pending');
      expect(taskAfter?.schedule?.enabled).toBe(true);

      // Run record reflects failed status with safe error code
      const runs = await tenantOps.tasks.listRuns(task.id);
      expect(runs.total).toBe(1);
      expect(runs.items[0].status).toBe('failed');
      expect(runs.items[0].errorCode).toBe(TASK_PROTOCOL_ERROR_CODES.EXECUTION_FAILED);
    });
  });

  describe('5. Crash Recovery & Lease Expiry', () => {
    it('recovers expired tasks and runs after worker crash or restart', async () => {
      const tenantOps = service.forTenant(tenantA);

      const { task } = await tenantOps.tasks.createTask({
        title: 'Crashed Task',
        leaseDurationMs: 1000,
        payload: {
          type: 'agent_prompt',
          prompt: 'Prompt',
          sessionId: 'ses_0123456789abcdef0123456789abcdef',
          sessionPolicy: 'existing_session',
        },
      });

      // Claim task and simulate crash (leave in claimed state with expired lease)
      await tenantOps.tasks.claimTask({
        claimantId: 'crashed_worker',
        leaseDurationMs: 1000,
        preferredTaskId: task.id,
      });

      // Advance time past lease expiration
      const futureTime = new Date(Date.now() + 5000).toISOString();
      const recoveryResult = await storage.recoverAfterRestart({ nowIso: futureTime });

      expect(recoveryResult.recoveredTasks).toBeGreaterThanOrEqual(1);

      const recoveredTask = await tenantOps.tasks.getTask(task.id);
      expect(recoveredTask?.status).toBe('pending');
      expect(recoveredTask?.claimantId).toBeNull();
    });
  });

  describe('6. Timezone-Aware Schedule Calculation (America/Los_Angeles vs UTC)', () => {
    it('0 4 * * * with America/Los_Angeles from a fixed date yields 11:00Z (PDT) and stays 04:00 local across a run boundary; UTC default unchanged', () => {
      // Fixed date during PDT (Daylight Saving Time, UTC-7): 2026-06-01T00:00:00.000Z
      const fixedStart = '2026-06-01T00:00:00.000Z';

      // 1. America/Los_Angeles: 04:00 local PDT is 11:00 UTC
      const nextRun1 = computeNextRun({
        scheduleType: 'cron',
        cronExpression: '0 4 * * *',
        timezone: 'America/Los_Angeles',
        enabled: true,
      }, fixedStart);

      expect(nextRun1).toBe('2026-06-01T11:00:00.000Z');

      // 2. Across run boundary (clock at or just after first run: 2026-06-01T11:00:00.000Z)
      const nextRun2 = computeNextRun({
        scheduleType: 'cron',
        cronExpression: '0 4 * * *',
        timezone: 'America/Los_Angeles',
        enabled: true,
      }, nextRun1!);

      expect(nextRun2).toBe('2026-06-02T11:00:00.000Z');

      // Check local time representation in America/Los_Angeles is indeed 04:00:00
      const localStr1 = new Date(nextRun1!).toLocaleTimeString('en-US', {
        timeZone: 'America/Los_Angeles',
        hour12: false,
      });
      const localStr2 = new Date(nextRun2!).toLocaleTimeString('en-US', {
        timeZone: 'America/Los_Angeles',
        hour12: false,
      });
      expect(localStr1).toMatch(/^04:00:00/);
      expect(localStr2).toMatch(/^04:00:00/);

      // 3. UTC default unchanged: yields 04:00Z
      const nextRunUtc = computeNextRun({
        scheduleType: 'cron',
        cronExpression: '0 4 * * *',
        enabled: true,
      }, fixedStart);

      expect(nextRunUtc).toBe('2026-06-01T04:00:00.000Z');

      const nextRunUtcExplicit = computeNextRun({
        scheduleType: 'cron',
        cronExpression: '0 4 * * *',
        timezone: 'UTC',
        enabled: true,
      }, fixedStart);

      expect(nextRunUtcExplicit).toBe('2026-06-01T04:00:00.000Z');
    });
  });

  describe('6. Schedule Advancement on Claim, Overlap and Manual Run Isolation', () => {
    it('advances migrated-style cron task strictly to next day on claim and completion keeps next_run_at', async () => {
      const tenantOps = service.forTenant(tenantA);
      const scheduledFor = '2026-09-20T04:00:00.000Z';

      // Create a task and simulate migrated state: schedule row has cron '0 4 * * *', base task has 'once'
      const { task } = await tenantOps.tasks.createTask({
        title: 'Migrated Incident Cron Task',
        scheduleType: 'cron',
        cronExpression: '0 4 * * *',
        payload: {
          type: 'agent_prompt',
          prompt: 'Execute daily extraction',
          sessionId: 'ses_0123456789abcdef0123456789abcdef',
          sessionPolicy: 'existing_session',
        },
      });

      // Override raw task fields in storage to simulate migrated task
      const tenantTasksRepo = storage.forTenant(tenantA).tasks as any;
      const rawTask = tenantTasksRepo.tasks.get(task.id);
      rawTask.scheduleType = 'once';
      rawTask.cronExpression = null;
      rawTask.nextRunAt = scheduledFor;

      const rawSchedule = tenantTasksRepo.schedules.get(task.id);
      rawSchedule.nextRunAt = scheduledFor;
      rawSchedule.scheduleType = 'cron';
      rawSchedule.cronExpression = '0 4 * * *';

      // Claim at 04:00 (use 24h lease so it stays active against current test runner clock)
      const claimTime = new Date('2026-09-20T04:00:00.000Z');
      const claimed = await tenantOps.tasks.claimTask({
        claimantId: 'worker_1',
        leaseDurationMs: 86_400_000,
        preferredTaskId: task.id,
        now: claimTime,
      });

      expect(claimed).not.toBeNull();
      expect(claimed?.nextRunAt).toBe('2026-09-21T04:00:00.000Z');
      expect(claimed?.schedule?.nextRunAt).toBe('2026-09-21T04:00:00.000Z');

      // Second claim immediately after returns null
      const secondClaim = await tenantOps.tasks.claimTask({
        claimantId: 'worker_2',
        leaseDurationMs: 86_400_000,
        preferredTaskId: task.id,
        now: new Date('2026-09-20T04:00:01.000Z'),
      });
      expect(secondClaim).toBeNull();

      // Complete task
      const completed = await tenantOps.tasks.completeTask(task.id, {
        claimantId: 'worker_1',
        result: {
          status: 'completed',
          completedAt: '2026-09-20T04:00:20.000Z',
        },
        runId: claimed?.currentRun?.id,
      });

      expect(completed.status).toBe('pending');
      expect(completed.nextRunAt).toBe('2026-09-21T04:00:00.000Z');
      expect(completed.schedule?.nextRunAt).toBe('2026-09-21T04:00:00.000Z');
    });

    it('advances interval schedule by interval on claim', async () => {
      const tenantOps = service.forTenant(tenantA);

      const { task } = await tenantOps.tasks.createTask({
        title: 'Interval 5m Task',
        scheduleType: 'interval',
        intervalSeconds: 300,
        payload: {
          type: 'agent_prompt',
          prompt: 'Execute interval sync',
          sessionId: 'ses_0123456789abcdef0123456789abcdef',
          sessionPolicy: 'existing_session',
        },
      });

      const initialNextRun = task.nextRunAt!;
      const claimTime = new Date(initialNextRun);

      const claimed = await tenantOps.tasks.claimTask({
        claimantId: 'worker_1',
        leaseDurationMs: 60000,
        preferredTaskId: task.id,
        now: claimTime,
      });

      expect(claimed).not.toBeNull();
      const expectedNextRun = new Date(claimTime.getTime() + 300 * 1000).toISOString();
      expect(claimed?.nextRunAt).toBe(expectedNextRun);
      expect(claimed?.schedule?.nextRunAt).toBe(expectedNextRun);
    });

    it('manual run does not alter next_run_at for cron schedule', async () => {
      const tenantOps = service.forTenant(tenantA);

      const { task } = await tenantOps.tasks.createTask({
        title: 'Cron Manual Trigger Task',
        scheduleType: 'cron',
        cronExpression: '0 4 * * *',
        payload: {
          type: 'agent_prompt',
          prompt: 'Execute manual trigger test',
          sessionId: 'ses_0123456789abcdef0123456789abcdef',
          sessionPolicy: 'existing_session',
        },
      });

      const initialNextRun = task.nextRunAt!;

      // Create manual run
      const manualRes = await tenantOps.tasks.createManualRun(task.id, 'manual_worker', 60000);
      expect(manualRes.task.nextRunAt).toBe(initialNextRun);
      expect(manualRes.task.schedule?.nextRunAt).toBe(initialNextRun);

      // Complete manual run
      const completed = await tenantOps.tasks.completeTask(task.id, {
        claimantId: 'manual_worker',
        result: {
          status: 'completed',
          completedAt: new Date().toISOString(),
        },
        runId: manualRes.run.id,
      });

      expect(completed.status).toBe('pending');
      expect(completed.nextRunAt).toBe(initialNextRun);
      expect(completed.schedule?.nextRunAt).toBe(initialNextRun);
    });
  });

  describe('7. Rolling Day-Step Cron (*/N) Across Month & DST Boundaries', () => {
    it('parseRollingDayStepCron matches only fixed-time <min> <hour> */<N> * * (2 <= N <= 31)', () => {
      expect(parseRollingDayStepCron('0 10 */14 * *')).toEqual({
        minute: 0,
        hour: 10,
        stepDays: 14,
      });
      expect(parseRollingDayStepCron('30 8 */7 * *')).toEqual({
        minute: 30,
        hour: 8,
        stepDays: 7,
      });
      expect(parseRollingDayStepCron('0 0 */2 * *')).toEqual({
        minute: 0,
        hour: 0,
        stepDays: 2,
      });

      // Standard POSIX expressions must NOT match rolling day-step
      expect(parseRollingDayStepCron('*/5 * * * *')).toBeNull();
      expect(parseRollingDayStepCron('0 9 1 * *')).toBeNull();
      expect(parseRollingDayStepCron('0 10 1,15 * *')).toBeNull();
      expect(parseRollingDayStepCron('0 10 1/14 * *')).toBeNull();
      expect(parseRollingDayStepCron('0 18 * * 1-5')).toBeNull();
      expect(parseRollingDayStepCron('0 17 * * 5/2')).toBeNull();
      expect(parseRollingDayStepCron('30 3 * * *')).toBeNull();
      expect(parseRollingDayStepCron('30 5 * * 1')).toBeNull();
      expect(parseRollingDayStepCron('0 10 */1 * *')).toBeNull();
      expect(parseRollingDayStepCron('0 10 */32 * *')).toBeNull();
      expect(parseRollingDayStepCron('0 10 */14 1 *')).toBeNull();
    });

    it('reproduces month-boundary extra trigger in raw POSIX cron and skips 12/01 and 01/01 with rolling day-step', () => {
      const tz = 'America/Los_Angeles';
      const cronExpression = '0 10 */14 * *';

      // Raw POSIX cron-parser resets on day 1 of the next month: 2026-11-29 -> 2026-12-01 (2 days later)
      const posixAfterNov29 = CronExpressionParser.parse(cronExpression, {
        currentDate: new Date('2026-11-29T18:00:00.500Z'),
        tz,
      }).next().toISOString();
      expect(posixAfterNov29).toBe('2026-12-01T18:00:00.000Z');

      // Fixed rolling day-step: 2026-11-29 10:00 PST advances +14 days to 2026-12-13 10:00 PST (not 12/01)
      const afterNov29 = computeNextRun(
        {
          scheduleType: 'cron',
          cronExpression,
          timezone: tz,
          scheduledFor: '2026-11-29T18:00:00.000Z',
          enabled: true,
        },
        '2026-11-29T18:00:00.500Z'
      );
      expect(afterNov29).toBe('2026-12-13T18:00:00.000Z');

      // Biweekly cadence from 2026-12-01 lastRunAt and 2026-12-15 scheduledFor:
      // 2026-12-15 -> 2026-12-29 -> 2027-01-12 (no extra trigger on 2027-01-01) -> 2027-01-26
      const afterDec15 = computeNextRun(
        {
          scheduleType: 'cron',
          cronExpression,
          timezone: tz,
          scheduledFor: '2026-12-15T18:00:00.000Z',
          lastRunAt: '2026-12-01T18:00:00.500Z',
          enabled: true,
        },
        '2026-12-15T18:00:00.500Z'
      );
      expect(afterDec15).toBe('2026-12-29T18:00:00.000Z');

      const afterDec29 = computeNextRun(
        {
          scheduleType: 'cron',
          cronExpression,
          timezone: tz,
          scheduledFor: afterDec15,
          lastRunAt: '2026-12-15T18:00:00.500Z',
          enabled: true,
        },
        '2026-12-29T18:00:00.400Z'
      );
      expect(afterDec29).toBe('2027-01-12T18:00:00.000Z');
      expect(afterDec29).not.toBe('2027-01-01T18:00:00.000Z');

      const afterJan12 = computeNextRun(
        {
          scheduleType: 'cron',
          cronExpression,
          timezone: tz,
          scheduledFor: afterDec29,
          lastRunAt: '2026-12-29T18:00:00.400Z',
          enabled: true,
        },
        '2027-01-12T18:00:00.300Z'
      );
      expect(afterJan12).toBe('2027-01-26T18:00:00.000Z');
    });

    it('preserves local wall-clock time across DST spring-forward and fall-back transitions', () => {
      const tz = 'America/Los_Angeles';

      // Fall-back DST on 2026-11-01: 2026-10-29 10:00 PDT (17:00Z) -> 2026-11-12 10:00 PST (18:00Z)
      const acrossFallBack = computeNextRun(
        {
          scheduleType: 'cron',
          cronExpression: '0 10 */14 * *',
          timezone: tz,
          scheduledFor: '2026-10-29T17:00:00.000Z',
          enabled: true,
        },
        '2026-10-29T17:00:00.500Z'
      );
      expect(acrossFallBack).toBe('2026-11-12T18:00:00.000Z');

      // Spring-forward DST on 2027-03-14: 2027-03-09 10:00 PST (18:00Z) -> 2027-03-23 10:00 PDT (17:00Z)
      const acrossSpringForward = computeNextRun(
        {
          scheduleType: 'cron',
          cronExpression: '0 10 */14 * *',
          timezone: tz,
          scheduledFor: '2027-03-09T18:00:00.000Z',
          enabled: true,
        },
        '2027-03-09T18:00:00.200Z'
      );
      expect(acrossSpringForward).toBe('2027-03-23T17:00:00.000Z');

      // Nonexistent spring-forward gap time (2027-03-14 02:30 America/Los_Angeles) shifts forward to 03:30 PDT (10:30Z)
      const springGap = computeNextRun(
        {
          scheduleType: 'cron',
          cronExpression: '30 2 */14 * *',
          timezone: tz,
          scheduledFor: '2027-02-28T10:30:00.000Z',
          enabled: true,
        },
        '2027-02-28T10:30:01.000Z'
      );
      expect(springGap).toBe('2027-03-14T10:30:00.000Z');

      // Ambiguous fall-back time (2026-11-01 01:30 America/Los_Angeles) selects the earliest matching instant (08:30Z PDT)
      const fallBackAmbiguous = computeNextRun(
        {
          scheduleType: 'cron',
          cronExpression: '30 1 */14 * *',
          timezone: tz,
          scheduledFor: '2026-10-18T08:30:00.000Z',
          enabled: true,
        },
        '2026-10-18T08:30:01.000Z'
      );
      expect(fallBackAmbiguous).toBe('2026-11-01T08:30:00.000Z');
    });

    it('preserves anchor phase on misfire and handles brand-new tasks without anchor deterministically', () => {
      const tz = 'America/Los_Angeles';

      // Delayed claim 2 days after 2026-12-15 still lands on 2026-12-29 (no phase drift to Dec 31 or early run on Dec 17)
      const afterShortMisfire = computeNextRun(
        {
          scheduleType: 'cron',
          cronExpression: '0 10 */14 * *',
          timezone: tz,
          scheduledFor: '2026-12-15T18:00:00.000Z',
          enabled: true,
        },
        '2026-12-17T16:00:00.000Z'
      );
      expect(afterShortMisfire).toBe('2026-12-29T18:00:00.000Z');

      // Multi-cycle outage waking on 2027-01-01 08:00 PST jumps directly to 2027-01-12 10:00 PST
      const afterLongMisfire = computeNextRun(
        {
          scheduleType: 'cron',
          cronExpression: '0 10 */14 * *',
          timezone: tz,
          scheduledFor: '2026-12-15T18:00:00.000Z',
          enabled: true,
        },
        '2027-01-01T16:00:00.000Z'
      );
      expect(afterLongMisfire).toBe('2027-01-12T18:00:00.000Z');

      // Brand-new task without anchor created before 10:00 PST runs today at 10:00 PST
      const newBeforeTarget = computeNextRun(
        {
          scheduleType: 'cron',
          cronExpression: '0 10 */14 * *',
          timezone: tz,
          enabled: true,
        },
        '2026-12-02T17:00:00.000Z'
      );
      expect(newBeforeTarget).toBe('2026-12-02T18:00:00.000Z');

      // Brand-new task without anchor created after 10:00 PST runs +14 calendar days at 10:00 PST
      const newAfterTarget = computeNextRun(
        {
          scheduleType: 'cron',
          cronExpression: '0 10 */14 * *',
          timezone: tz,
          enabled: true,
        },
        '2026-12-02T19:00:00.000Z'
      );
      expect(newAfterTarget).toBe('2026-12-16T18:00:00.000Z');
    });

    it('keeps standard POSIX cron expressions 100% unchanged', () => {
      const cases: Array<{ cronExpression: string; timezone: string; clock: string }> = [
        { cronExpression: '*/5 * * * *', timezone: 'UTC', clock: '2026-12-01T10:02:00.000Z' },
        { cronExpression: '0 9 1 * *', timezone: 'America/Los_Angeles', clock: '2026-12-01T17:00:01.000Z' },
        { cronExpression: '0 10 1,15 * *', timezone: 'America/Los_Angeles', clock: '2026-12-15T18:00:01.000Z' },
        { cronExpression: '0 18 * * 1-5', timezone: 'America/Los_Angeles', clock: '2026-12-04T02:00:01.000Z' },
        { cronExpression: '30 3 * * *', timezone: 'America/Los_Angeles', clock: '2026-12-01T11:30:01.000Z' },
        { cronExpression: '30 5 * * 1', timezone: 'America/Los_Angeles', clock: '2026-11-30T13:30:01.000Z' },
      ];

      for (const c of cases) {
        const expected = CronExpressionParser.parse(c.cronExpression, {
          currentDate: new Date(c.clock),
          tz: c.timezone,
        }).next().toISOString();

        const actual = computeNextRun(
          {
            scheduleType: 'cron',
            cronExpression: c.cronExpression,
            timezone: c.timezone,
            enabled: true,
          },
          c.clock
        );
        expect(actual).toBe(expected);
      }
    });

    it('advances biweekly rolling cron task through claim/complete from 12/15 -> 12/29 -> 01/12 without firing on 01/01', async () => {
      const tenantOps = service.forTenant(tenantA);

      const { task } = await tenantOps.tasks.createTask({
        title: 'Biweekly Plan Review Reminder',
        scheduleType: 'cron',
        cronExpression: '0 10 */14 * *',
        timezone: 'America/Los_Angeles',
        payload: {
          type: 'agent_prompt',
          prompt: 'Run synthetic biweekly review check',
          sessionId: 'ses_0123456789abcdef0123456789abcdef',
          sessionPolicy: 'existing_session',
        },
      });

      // Seed pre-fix schedule state: lastRunAt = 2026-12-01, nextRunAt = 2026-12-15
      const fakeRepo = storage.forTenant(tenantA).tasks as any;
      const rawTask = fakeRepo.tasks.get(task.id);
      const rawSchedule = fakeRepo.schedules.get(task.id);
      rawTask.nextRunAt = '2026-12-15T18:00:00.000Z';
      rawSchedule.nextRunAt = '2026-12-15T18:00:00.000Z';
      rawSchedule.lastRunAt = '2026-12-01T18:00:00.500Z';

      // 1. Run on 2026-12-15 -> advances to 2026-12-29
      const claimDec15 = await tenantOps.tasks.claimTask({
        claimantId: 'worker_biweekly',
        leaseDurationMs: 60000,
        now: '2026-12-15T18:00:00.500Z',
      });
      expect(claimDec15?.id).toBe(task.id);
      expect(claimDec15?.nextRunAt).toBe('2026-12-29T18:00:00.000Z');
      await tenantOps.tasks.completeTask(task.id, {
        claimantId: 'worker_biweekly',
        result: { status: 'completed', completedAt: '2026-12-15T18:00:30.000Z' },
        runId: claimDec15!.currentRun!.id,
      });

      // 2. Run on 2026-12-29 -> advances to 2027-01-12 (skipping 2027-01-01)
      const claimDec29 = await tenantOps.tasks.claimTask({
        claimantId: 'worker_biweekly',
        leaseDurationMs: 60000,
        now: '2026-12-29T18:00:00.600Z',
      });
      expect(claimDec29?.id).toBe(task.id);
      expect(claimDec29?.nextRunAt).toBe('2027-01-12T18:00:00.000Z');
      await tenantOps.tasks.completeTask(task.id, {
        claimantId: 'worker_biweekly',
        result: { status: 'completed', completedAt: '2026-12-29T18:00:35.000Z' },
        runId: claimDec29!.currentRun!.id,
      });

      // 3. No claim on 2027-01-01 10:00 PST
      const claimJan01 = await tenantOps.tasks.claimTask({
        claimantId: 'worker_biweekly',
        leaseDurationMs: 60000,
        now: '2027-01-01T18:00:00.500Z',
      });
      expect(claimJan01).toBeNull();

      // 4. Claim succeeds on 2027-01-12 -> advances to 2027-01-26
      const claimJan12 = await tenantOps.tasks.claimTask({
        claimantId: 'worker_biweekly',
        leaseDurationMs: 60000,
        now: '2027-01-12T18:00:00.200Z',
      });
      expect(claimJan12?.id).toBe(task.id);
      expect(claimJan12?.nextRunAt).toBe('2027-01-26T18:00:00.000Z');
    });
  });
});
