import { describe, it, expect } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import * as dshToolsPlugin from '../src/index.js';
import {
  createCreateTaskTool,
  createCancelTaskTool,
  createListTasksTool,
  createGetTaskTool,
  CANONICAL_TASK_ID_REGEX,
  isCancelTaskResult,
  isListTasksResult,
  isGetTaskResult,
} from '../src/index.js';
import type { PlatformClientService, ToolDefinition } from '../src/types.js';
import { PlatformToolError } from '../src/errors.js';
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';

class MockToolsService extends Service {
  public registeredTools: ToolDefinition[] = [];

  constructor(ctx: Context) {
    super(ctx, 'tools');
  }

  register(tool: ToolDefinition) {
    this.registeredTools.push(tool);
    return () => {
      const index = this.registeredTools.indexOf(tool);
      if (index !== -1) {
        this.registeredTools.splice(index, 1);
      }
    };
  }
}

describe('dsh-tools: task management tools (cancel_task, list_tasks, get_task, create_task taskId render)', () => {
  const validTaskId = 'task_11111111222233334444555566667777';
  const validHpcTaskId = 'task_hpc_111122223333444455556666';

  describe('create_task tool taskId confirmation in render (CF-02 / GAP-04)', () => {
    it('render output contains taskId in confirmation text', () => {
      const tool = createCreateTaskTool(() => undefined);
      const renderFn = tool.output?.render;
      expect(renderFn).toBeDefined();

      const blocks = renderFn!(
        {},
        {
          success: true,
          taskId: validTaskId,
          title: 'Benchmark Plan Task',
          status: 'pending',
          isIdempotentHit: false,
        }
      );

      expect(blocks).toHaveLength(1);
      expect(blocks[0].type).toBe('text');
      expect((blocks[0] as any).text).toBe(
        `Task created: ${validTaskId} ("Benchmark Plan Task", Status: pending, IdempotentHit: false)`
      );
    });
  });

  describe('cancel_task tool', () => {
    it('validates canonical task ID regex', () => {
      expect(CANONICAL_TASK_ID_REGEX.test(validTaskId)).toBe(true);
      expect(CANONICAL_TASK_ID_REGEX.test(validHpcTaskId)).toBe(true);
      expect(CANONICAL_TASK_ID_REGEX.test('invalid_id')).toBe(false);
      expect(CANONICAL_TASK_ID_REGEX.test(` ${validTaskId} `)).toBe(false);
    });

    it('cancels task via POST /api/manage/tasks/:id/cancel and renders cancelled status', async () => {
      let requestedPath = '';
      let requestMethod = '';

      const mockClient: PlatformClientService = {
        async request(p, opts: any) {
          requestedPath = p;
          requestMethod = opts?.method;
          return {
            status: 200,
            data: {
              success: true,
              data: {
                id: validTaskId,
                status: 'cancelled',
                cancelled: true,
              },
            },
          };
        },
      };

      const tool = createCancelTaskTool(() => mockClient);
      const res = await tool.execute({ taskId: validTaskId });

      expect(res.success).toBe(true);
      expect(res.taskId).toBe(validTaskId);
      expect(res.status).toBe('cancelled');
      expect(res.cancelled).toBe(true);
      expect(requestedPath).toBe(`/api/manage/tasks/${validTaskId}/cancel`);
      expect(requestMethod).toBe('POST');

      // Test render output
      const renderFn = tool.output?.render;
      expect(renderFn).toBeDefined();
      const blocks = renderFn!({}, res as any);
      expect(blocks).toHaveLength(1);
      expect((blocks[0] as any).text).toBe(`Task cancelled: ${validTaskId} (Status: cancelled)`);
    });

    it('rejects unrecognized arguments or malformed taskId', async () => {
      const tool = createCancelTaskTool(() => ({} as any));

      await expect(tool.execute({ taskId: validTaskId, extra: 'bad' })).rejects.toThrow(
        /Unrecognized field "extra"/
      );
      await expect(tool.execute({ taskId: 'bad-task-id' })).rejects.toThrow(
        /Authoritative canonical taskId is required/
      );
      await expect(tool.execute('not-an-object')).rejects.toThrow(
        /cancel_task requires an arguments object/
      );
    });

    it('handles client unavailable error', async () => {
      const tool = createCancelTaskTool(() => undefined);
      await expect(tool.execute({ taskId: validTaskId })).rejects.toThrow(PlatformToolError);
    });
  });

  describe('list_tasks tool', () => {
    it('lists tasks via GET /api/manage/tasks and formats output render with nextRunAt', async () => {
      let requestedPath = '';
      let requestMethod = '';
      let requestQuery: any = null;

      const mockClient: PlatformClientService = {
        async request(p, opts: any) {
          requestedPath = p;
          requestMethod = opts?.method;
          requestQuery = opts?.query;
          return {
            status: 200,
            data: {
              success: true,
              data: [
                {
                  id: validTaskId,
                  title: 'Daily Cleanup',
                  status: 'pending',
                  priority: 'high',
                  nextRunAt: '2026-09-25T00:00:00.000Z',
                },
                {
                  id: validHpcTaskId,
                  title: 'Compute Node Sync',
                  status: 'running',
                  priority: 'urgent',
                },
              ],
            },
          };
        },
      };

      const tool = createListTasksTool(() => mockClient);
      const res = await tool.execute({ status: 'pending', limit: 10 });

      expect(res.success).toBe(true);
      expect(res.count).toBe(2);
      expect(res.tasks).toHaveLength(2);
      expect(res.tasks[0].taskId).toBe(validTaskId);
      expect(res.tasks[0].title).toBe('Daily Cleanup');
      expect(res.tasks[0].nextRunAt).toBe('2026-09-25T00:00:00.000Z');
      expect(res.tasks[1].taskId).toBe(validHpcTaskId);

      expect(requestedPath).toBe('/api/manage/tasks');
      expect(requestMethod).toBe('GET');
      expect(requestQuery).toEqual({ status: 'pending', limit: 10 });

      // Test render output
      const renderFn = tool.output?.render;
      expect(renderFn).toBeDefined();
      const blocks = renderFn!({}, res as any);
      expect(blocks).toHaveLength(1);
      const renderedText = (blocks[0] as any).text;
      expect(renderedText).toContain(`[${validTaskId}] "Daily Cleanup" (pending, next: 2026-09-25T00:00:00.000Z)`);
      expect(renderedText).toContain(`[${validHpcTaskId}] "Compute Node Sync" (running)`);
    });

    it('renders "No tasks found." when empty', async () => {
      const tool = createListTasksTool(() => undefined);
      const renderFn = tool.output?.render;
      const blocks = renderFn!({}, { success: true, tasks: [], count: 0 });
      expect((blocks[0] as any).text).toBe('No tasks found.');
    });

    it('validates filter arguments', async () => {
      const tool = createListTasksTool(() => ({} as any));
      await expect(tool.execute({ status: 'invalid_status' })).rejects.toThrow(/Invalid task status filter/);
      await expect(tool.execute({ limit: 0 })).rejects.toThrow(/integer between 1 and 100/);
      await expect(tool.execute({ limit: 101 })).rejects.toThrow(/integer between 1 and 100/);
      await expect(tool.execute({ offset: -1 })).rejects.toThrow(/non-negative integer/);
      await expect(tool.execute({ unknownField: true })).rejects.toThrow(/Unrecognized field/);
    });

    it('accepts null values returned by platform (dueDate, nextRunAt, lastRun) and reproduces F-41 schema defect', async () => {
      // 1. Unpatched legacy schema reproducing F-41 failure
      const unpatchedSchema = {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                taskId: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string' },
                priority: { type: 'string' },
                nextRunAt: { type: 'string' },
                dueDate: { type: 'string' },
                createdAt: { type: 'string' },
              },
              required: ['taskId', 'title', 'status'],
            },
          },
          count: { type: 'number' },
        },
        required: ['success', 'tasks', 'count'],
        additionalProperties: false,
      };

      // Exact F-41 scenario: platform returns tasks with null dueDate / nextRunAt / lastRun
      const f41PlatformTasks = [
        {
          id: 'task_00000000000000000000000000000101',
          title: 'Daily 23:00 Notification Reminder',
          status: 'cancelled',
          priority: null,
          nextRunAt: null,
          dueDate: null,
          lastRun: null,
          createdAt: '2026-09-24T15:00:00.000Z',
        },
        {
          id: 'task_00000000000000000000000000000102',
          title: 'One-off Analysis Task',
          status: 'completed',
          priority: 'medium',
          nextRunAt: null,
          dueDate: null,
          lastRun: '2026-09-24T16:00:00.000Z',
        },
      ];

      const mockClient: PlatformClientService = {
        async request() {
          return {
            status: 200,
            data: {
              success: true,
              data: f41PlatformTasks,
            },
          };
        },
      };

      const tool = createListTasksTool(() => mockClient);
      const res = await tool.execute({});

      // Reproduce F-41 failure: unpatched schema rejects null nextRunAt and dueDate with INVALID_TOOL_OUTPUT
      const f41Violations = validateJsonSchemaValue(unpatchedSchema as any, res, 'value');
      expect(f41Violations.length).toBeGreaterThan(0);
      expect(f41Violations).toContain('"value.tasks[0].nextRunAt" must be a string');
      expect(f41Violations).toContain('"value.tasks[0].dueDate" must be a string');
      expect(f41Violations).toContain('"value.tasks[1].nextRunAt" must be a string');
      expect(f41Violations).toContain('"value.tasks[1].dueDate" must be a string');

      // Verify fix: patched schema in tool.output.schema accepts null values with 0 violations
      expect(tool.output?.schema).toBeDefined();
      const patchedViolations = validateJsonSchemaValue(tool.output!.schema as any, res, 'value');
      expect(patchedViolations).toEqual([]);

      // Verify task fields preserved accurately
      expect(res.tasks[0].taskId).toBe('task_00000000000000000000000000000101');
      expect(res.tasks[0].nextRunAt).toBeNull();
      expect(res.tasks[0].dueDate).toBeNull();
      expect(res.tasks[0].lastRun).toBeNull();
      expect(res.tasks[0].priority).toBeNull();
      expect(res.tasks[1].lastRun).toBe('2026-09-24T16:00:00.000Z');

      // Verify render handles null nextRunAt gracefully without "next: null"
      const renderFn = tool.output?.render;
      const blocks = renderFn!({}, res as any);
      expect(blocks).toHaveLength(1);
      const text = (blocks[0] as any).text;
      expect(text).toContain('[task_00000000000000000000000000000101] "Daily 23:00 Notification Reminder" (cancelled)');
      expect(text).not.toContain('next: null');
    });
  });

  describe('get_task tool', () => {
    it('retrieves single task via GET /api/manage/tasks/:id', async () => {
      let requestedPath = '';

      const mockClient: PlatformClientService = {
        async request(p) {
          requestedPath = p;
          return {
            status: 200,
            data: {
              success: true,
              data: {
                task: {
                  id: validTaskId,
                  title: 'Deep Research Task',
                  status: 'running',
                  priority: 'medium',
                  nextRunAt: null,
                },
              },
            },
          };
        },
      };

      const tool = createGetTaskTool(() => mockClient);
      const res = await tool.execute({ taskId: validTaskId });

      expect(res.success).toBe(true);
      expect(res.task.taskId).toBe(validTaskId);
      expect(res.task.title).toBe('Deep Research Task');
      expect(res.task.status).toBe('running');
      expect(requestedPath).toBe(`/api/manage/tasks/${validTaskId}`);

      // Test render output
      const renderFn = tool.output?.render;
      const blocks = renderFn!({}, res as any);
      expect((blocks[0] as any).text).toBe(`Task [${validTaskId}]: "Deep Research Task" (Status: running)`);
    });

    it('rejects invalid taskId format or unrecognized arguments', async () => {
      const tool = createGetTaskTool(() => ({} as any));
      await expect(tool.execute({ taskId: 'invalid-id' })).rejects.toThrow(/Authoritative canonical taskId is required/);
      await expect(tool.execute({ taskId: validTaskId, extra: 'bad' })).rejects.toThrow(/Unrecognized field "extra"/);
    });

    it('passes output schema validation when dueDate is null, omitted/undefined, or ISO string and handles nullable fields', async () => {
      const unpatchedSchema = {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          task: {
            type: 'object',
            properties: {
              taskId: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string' },
              priority: { type: 'string' },
              nextRunAt: { type: 'string' },
              dueDate: { type: 'string' },
              createdAt: { type: 'string' },
            },
            required: ['taskId', 'title', 'status'],
          },
        },
        required: ['success', 'task'],
        additionalProperties: false,
      };

      // Case 1: Recurring cron task with dueDate: null and nextRunAt string (reproduces exact schema defect)
      const nullDueDateClient: PlatformClientService = {
        async request() {
          return {
            status: 200,
            data: {
              success: true,
              data: {
                id: validHpcTaskId,
                title: 'Biweekly Plan Review',
                status: 'pending',
                priority: 'medium',
                nextRunAt: '2026-12-15T18:00:00.000Z',
                dueDate: null,
                createdAt: '2026-05-01T00:00:00.000Z',
                schedule: {
                  lastRunAt: '2026-12-01T18:00:00.500Z',
                },
              },
            },
          };
        },
      };

      const tool1 = createGetTaskTool(() => nullDueDateClient);
      const resNullDueDate = await tool1.execute({ taskId: validHpcTaskId });

      const legacyViolations = validateJsonSchemaValue(unpatchedSchema as any, resNullDueDate, 'value');
      expect(legacyViolations).toContain('"value.task.dueDate" must be a string');

      expect(validateJsonSchemaValue(tool1.output!.schema as any, resNullDueDate, 'value')).toEqual([]);
      expect(resNullDueDate.task.dueDate).toBeNull();
      expect(resNullDueDate.task.nextRunAt).toBe('2026-12-15T18:00:00.000Z');
      expect(resNullDueDate.task.lastRun).toBe('2026-12-01T18:00:00.500Z');

      // Case 2: Platform omits dueDate/priority/createdAt and returns nextRunAt: null
      const omittedFieldsClient: PlatformClientService = {
        async request() {
          return {
            status: 200,
            data: {
              success: true,
              data: {
                id: validTaskId,
                title: 'Paused Reminder Task',
                status: 'pending',
                nextRunAt: null,
              },
            },
          };
        },
      };

      const tool2 = createGetTaskTool(() => omittedFieldsClient);
      const resOmitted = await tool2.execute({ taskId: validTaskId });
      expect(validateJsonSchemaValue(tool2.output!.schema as any, resOmitted, 'value')).toEqual([]);
      expect(resOmitted.task.dueDate).toBeNull();
      expect(resOmitted.task.nextRunAt).toBeNull();
      expect('priority' in resOmitted.task).toBe(false);
      expect('createdAt' in resOmitted.task).toBe(false);
      expect('lastRun' in resOmitted.task).toBe(false);

      // Case 3: Platform returns canonical ISO dueDate string and null priority/createdAt/lastRun
      const stringDueDateClient: PlatformClientService = {
        async request() {
          return {
            status: 200,
            data: {
              success: true,
              data: {
                id: validTaskId,
                title: 'Scheduled One-Off Task',
                status: 'pending',
                priority: null,
                nextRunAt: '2026-12-31T23:59:59.000Z',
                dueDate: '2026-12-31T23:59:59.000Z',
                createdAt: null,
                lastRun: null,
              },
            },
          };
        },
      };

      const tool3 = createGetTaskTool(() => stringDueDateClient);
      const resStringDueDate = await tool3.execute({ taskId: validTaskId });
      expect(validateJsonSchemaValue(tool3.output!.schema as any, resStringDueDate, 'value')).toEqual([]);
      expect(resStringDueDate.task.dueDate).toBe('2026-12-31T23:59:59.000Z');
      expect(resStringDueDate.task.priority).toBeNull();
      expect(resStringDueDate.task.createdAt).toBeNull();
      expect(resStringDueDate.task.lastRun).toBeNull();

      // Case 4: Direct client.getTask returning omitted dueDate (undefined) passes schema validation
      const directClient: PlatformClientService = {
        async getTask(id) {
          return {
            success: true,
            task: {
              taskId: id,
              title: 'Direct Client Task',
              status: 'pending',
            },
          };
        },
      };

      const tool4 = createGetTaskTool(() => directClient);
      const resDirect = await tool4.execute({ taskId: validTaskId });
      expect(validateJsonSchemaValue(tool4.output!.schema as any, resDirect, 'value')).toEqual([]);
      expect(resDirect.task.dueDate).toBeUndefined();
    });
  });

  describe('Cordis plugin registration with task management tools', () => {
    it('registers all 8 tools when enableTaskManagementTools or workspaceBoundaryRoot is set', async () => {
      const dummyWorkspaceRoot = path.join(os.tmpdir(), 'dsh-plugin-test-ws-8');
      const ctx = new Context();
      const toolsService = new MockToolsService(ctx);

      const fork = await ctx.plugin(dshToolsPlugin, {
        workspaceBoundaryRoot: dummyWorkspaceRoot,
      });

      expect(toolsService.registeredTools.length).toBe(8);
      const names = toolsService.registeredTools.map((t) => t.name);
      expect(names).toContain('send_platform_message');
      expect(names).toContain('send_file');
      expect(names).toContain('create_task');
      expect(names).toContain('update_task');
      expect(names).toContain('check_quota');
      expect(names).toContain('cancel_task');
      expect(names).toContain('list_tasks');
      expect(names).toContain('get_task');

      await fork.dispose();
      expect(toolsService.registeredTools.length).toBe(0);
    });
  });
});
