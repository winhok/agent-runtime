import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentLoop, LocalTraceRecorder } from '@knolume/runtime';
import { ToolExecutionPipeline, ToolHookPipeline, ToolRegistry } from '@knolume/runtime/tools';
import { simulateReadableStream, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';

const notes = new Map([['seed', 'Initial note']]);
const executedWrites = [];
const registry = new ToolRegistry([
  {
    name: 'read_note',
    description: 'Read an in-memory note by key.',
    capabilities: ['read'],
    inputSchema: z.strictObject({ key: z.string().min(1) }),
    execute: async ({ key }) => notes.get(key) ?? 'Note missing',
  },
  {
    name: 'write_note',
    description: 'Store an in-memory note by key.',
    capabilities: ['write'],
    inputSchema: z.strictObject({ key: z.string().min(1), value: z.string() }),
    execute: async ({ key, value }) => {
      executedWrites.push(key);
      notes.set(key, value);
      return `Saved ${key}`;
    },
  },
]);

const hooks = new ToolHookPipeline();
hooks.registerPre('trim-key', (_name, input) => ({
  action: 'modify',
  modifiedInput: { ...input, key: input.key.trim() },
}));
hooks.registerPost('label-result', (_name, _input, output) => ({
  action: 'modify',
  modifiedOutput: `Fixture result: ${output}`,
}));
const pipeline = new ToolExecutionPipeline(hooks);
const approvals = [];
const context = { runId: 'fixture-run', productId: 'example', userId: 'fixture-user' };

/** @type {import('@knolume/runtime').AgentToolRuntime} */
const toolRuntime = {
  getTools(selection) {
    return Object.fromEntries(registry.getActiveTools(selection).map((definition) => [
      definition.name,
      tool({
        description: definition.description,
        inputSchema: definition.inputSchema,
        execute: (input, { abortSignal }) => pipeline.execute(definition, input, {
          ...context,
          abortSignal,
        }, {
          enforcePermissions: true,
          requestApproval: async ({ input }) => {
            // The host receives the validated, hook-modified input.
            approvals.push(input.key);
            return input.key === 'draft';
          },
        }),
      }),
    ]));
  },
};

const calls = [
  { toolName: 'read_note', input: { key: ' seed ' } },
  { toolName: 'write_note', input: { key: ' draft ', value: 'Approved note' } },
  { toolName: 'write_note', input: { key: ' archive ', value: 'Rejected note' } },
];
const usage = { inputTokens: { total: 1, noCache: 1 }, outputTokens: { total: 1, text: 1 } };
let step = 0;
const model = new MockLanguageModelV4({
  doStream: async () => {
    const call = calls[step++];
    const chunks = call ? [{
      type: 'tool-call',
      toolCallId: `fixture-call-${step}`,
      toolName: call.toolName,
      input: JSON.stringify(call.input),
    }] : [
      { type: 'text-start', id: 'answer' },
      { type: 'text-delta', id: 'answer', delta: 'Read the seed, saved the draft, and skipped the archive.' },
      { type: 'text-end', id: 'answer' },
    ];
    return { stream: simulateReadableStream({ chunks: [...chunks, {
      type: 'finish', finishReason: { unified: call ? 'tool-calls' : 'stop', raw: undefined }, usage,
    }] }) };
  },
});

const directory = await mkdtemp(join(tmpdir(), 'knolume-tool-pipeline-'));
try {
  const trace = await LocalTraceRecorder.start({ directory, sessionId: 'fixture', model: model.modelId });
  const result = await agentLoop({
    model,
    toolRuntime,
    messages: [{ role: 'user', content: 'Read the seed note and try saving a draft and an archive.' }],
    system: 'Use the fixture tools to handle the notes, then summarize the results.',
    maxSteps: 4,
    trace,
  });
  assert.equal(result.termination, 'completed');
  assert.equal(result.stats.toolCalls, 3);
  assert.deepEqual(approvals, ['draft', 'archive']);
  assert.deepEqual(executedWrites, ['draft']);
  assert.equal(notes.get('draft'), 'Approved note');
  assert.equal(notes.has('archive'), false);

  const outcomes = pipeline.getAuditLog().map(({ tool, outcome, permission }) => ({
    tool, outcome, ...permission,
  }));
  assert.deepEqual(outcomes, [
    { tool: 'read_note', outcome: 'completed', level: 'allow', approval: 'not_required' },
    { tool: 'write_note', outcome: 'completed', level: 'ask', approval: 'approved' },
    { tool: 'write_note', outcome: 'denied', level: 'ask', approval: 'rejected' },
  ]);
  const finalPrompt = JSON.stringify(model.doStreamCalls.at(-1)?.prompt);
  assert.ok(finalPrompt.includes('Fixture result: Initial note'));
  assert.ok(finalPrompt.includes('Fixture result: Saved draft'));
  assert.ok(finalPrompt.includes('[Execution denied] Approval rejected'));

  await trace.finish('completed');
  const events = (await readFile(trace.filePath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(events[0].type, 'trace_started');
  assert.equal(events.filter(({ type }) => type === 'step_completed').length, 4);
  assert.equal(events.at(-1).type, 'trace_finished');
  assert.equal(events.at(-1).status, 'completed');

  console.log(result.text);
  console.table(outcomes);
  console.log(`Trace recorded ${events.length} events in a temporary directory.`);
} finally {
  await rm(directory, { recursive: true, force: true });
}
