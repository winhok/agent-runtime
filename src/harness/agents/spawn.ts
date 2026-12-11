import type { LanguageModel, ModelMessage } from "ai";
import { type AgentEvent, agentLoop } from "../agent/loop.js";
import type {
  AgentToolRuntime,
  AgentToolSelection,
} from "../agent/tool-runtime.js";
import { LocalTraceRecorder } from "../trace/recorder.js";
import type { UsageRecorder } from "../usage/tracker.js";
import { resolveSubAgentProfile } from "./profiles.js";
import type { SubAgentRegistry } from "./registry.js";
import type { SpawnRequest, SubAgentProfile } from "./types.js";

export interface SpawnContext {
  guardrails?: import("../guardrails/index.js").AgentGuardrails;
  model: LanguageModel;
  createToolRuntime: (agentId: string) => AgentToolRuntime;
  agentRegistry: SubAgentRegistry;
  profiles: Record<string, SubAgentProfile>;
  currentDepth: number;
  tracker?: UsageRecorder;
  traceDirectory?: string;
  parentRunId?: string;
  parentTraceId?: string;
  abortSignal?: AbortSignal;
  executionContextDescription?: string;
  projectRules?: string;
  runtimePromptSections?: Array<{ requiredTool: string; text: string }>;
}

const MAX_STEPS = 30;

const AGENT_COLORS = [
  "\x1b[36m",
  "\x1b[33m",
  "\x1b[35m",
  "\x1b[32m",
  "\x1b[34m",
];
const RESET = "\x1b[0m";

function agentTag(index: number, runId: string): string {
  const color = AGENT_COLORS[index % AGENT_COLORS.length] ?? "";
  return `${color}[Agent-${index + 1}:${runId}]${RESET}`;
}

function buildSubAgentSystem(
  profileName: string,
  profile: SubAgentProfile,
  toolRuntime: AgentToolRuntime,
  selection: AgentToolSelection,
  executionContextDescription?: string,
  projectRules?: string,
  runtimePromptSections: Array<{ requiredTool: string; text: string }> = [],
): string {
  const activeToolNames = Object.keys(toolRuntime.getTools(selection));
  const activeTools = activeToolNames.join(", ");
  const activeToolSet = new Set(activeToolNames);
  const deferred = toolRuntime.getDeferredToolSummary?.(selection);
  return [
    `You are a sub-agent carrying out a single task independently. Your profile is ${profileName}.`,
    profile.systemPrompt,
    "Work only on the assigned task and make no assumptions about the parent agent’s conversation history. You may call tools in parallel for independent lookups.",
    executionContextDescription,
    projectRules,
    ...runtimePromptSections
      .filter((section) => activeToolSet.has(section.requiredTool))
      .map((section) => section.text),
    `Available tools: ${activeTools || "None"}`,
    deferred,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export async function spawnAgent(
  request: SpawnRequest,
  ctx: SpawnContext,
  index = 0,
  parallel = false,
): Promise<string> {
  let resolved: ReturnType<typeof resolveSubAgentProfile>;
  try {
    resolved = resolveSubAgentProfile(request, ctx.profiles, parallel);
  } catch (error) {
    return `[spawn] Denied: ${error instanceof Error ? error.message : String(error)}`;
  }

  const { ok, reason } = ctx.agentRegistry.canSpawn(ctx.currentDepth);
  if (!ok) return `[spawn] Denied: ${reason}`;

  const runId = ctx.agentRegistry.generateId();
  const tag = agentTag(index, runId);
  const messages: ModelMessage[] = [{ role: "user", content: request.task }];
  ctx.agentRegistry.register({
    id: runId,
    ...(ctx.parentRunId ? { parentRunId: ctx.parentRunId } : {}),
    ...(ctx.parentTraceId ? { parentTraceId: ctx.parentTraceId } : {}),
    task: request.task,
    profile: resolved.name,
    status: "running",
    depth: ctx.currentDepth + 1,
    startedAt: new Date().toISOString(),
  });

  const timeout =
    request.timeout || ctx.agentRegistry.getConfig().defaultTimeout;
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(ctx.abortSignal?.reason);
  if (ctx.abortSignal?.aborted) abortFromParent();
  else
    ctx.abortSignal?.addEventListener("abort", abortFromParent, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(
      new DOMException(
        `Sub-agent timed out after ${timeout}ms`,
        "TimeoutError",
      ),
    );
  }, timeout);
  const toolRuntime = ctx.createToolRuntime(runId);
  let partialText = "";
  let trace: LocalTraceRecorder | undefined;

  const eventSink = (event: AgentEvent): void => {
    switch (event.type) {
      case "step_started":
        partialText = "";
        console.log(`  ${tag} Step ${event.step}/${MAX_STEPS}`);
        break;
      case "text_delta":
        partialText += event.text;
        break;
      case "tool_started":
        console.log(
          `  ${tag} Calling ${event.tool}(${JSON.stringify(event.input).slice(0, 80)})`,
        );
        break;
      case "loop_detected":
        console.log(`  ${tag} ${event.message}`);
        break;
      case "retry_scheduled":
        console.log(
          `  ${tag} Retrying model call ${event.attempt}/${event.maxRetries}`,
        );
        break;
    }
  };

  try {
    trace = await LocalTraceRecorder.start({
      ...(ctx.traceDirectory ? { directory: ctx.traceDirectory } : {}),
      sessionId: runId,
      model: typeof ctx.model === "string" ? ctx.model : ctx.model.modelId,
      ...(ctx.parentTraceId ? { parentTraceId: ctx.parentTraceId } : {}),
      ...(ctx.parentRunId ? { parentRunId: ctx.parentRunId } : {}),
    });
    ctx.agentRegistry.attachTrace(runId, trace.filePath);
    console.log(
      `  ${tag} Starting [${resolved.name}${parallel ? ", parallel read-only" : ""}]: ${request.task.slice(0, 50)}`,
    );
    const result = await agentLoop({
      guardrails: ctx.guardrails,
      model: ctx.model,
      toolRuntime,
      toolSelection: resolved.selection,
      messages,
      system: buildSubAgentSystem(
        resolved.name,
        resolved.profile,
        toolRuntime,
        resolved.selection,
        ctx.executionContextDescription,
        ctx.projectRules,
        ctx.runtimePromptSections,
      ),
      ...(ctx.tracker ? { tracker: ctx.tracker } : {}),
      eventSink,
      ...(trace ? { trace } : {}),
      maxSteps: MAX_STEPS,
      abortSignal: controller.signal,
      forceFinalStep: true,
    });
    const output = result.text || "(No output)";
    ctx.agentRegistry.complete(runId, output, result.stats);
    await trace.finish("completed");
    console.log(
      `  ${tag} Completed (${result.stats.steps} steps, ${result.stats.toolCalls} tool calls, ${output.length} characters)`,
    );
    return output;
  } catch (error) {
    const isAbort =
      (error instanceof Error && error.name === "AbortError") ||
      controller.signal.aborted;
    const parentCancelled =
      isAbort && !timedOut && ctx.abortSignal?.aborted === true;
    const errorMessage = parentCancelled
      ? "Parent run was cancelled"
      : isAbort
        ? `Execution timed out (${timeout / 1000}s)`
        : error instanceof Error
          ? error.message
          : String(error);
    if (parentCancelled) ctx.agentRegistry.cancel(runId, errorMessage);
    else ctx.agentRegistry.fail(runId, errorMessage, isAbort);
    await trace?.finish(isAbort ? "cancelled" : "failed", error);
    console.log(
      `  ${tag} ${parentCancelled ? "Cancelled" : isAbort ? "Timed out" : "Failed"}: ${errorMessage}`,
    );
    if (parentCancelled) {
      throw controller.signal.reason instanceof Error
        ? controller.signal.reason
        : new DOMException("Parent run aborted", "AbortError");
    }
    if (isAbort && partialText) return `[Partial result] ${partialText}`;
    return `[Sub-agent execution failed] ${errorMessage}`;
  } finally {
    clearTimeout(timer);
    ctx.abortSignal?.removeEventListener("abort", abortFromParent);
  }
}

export async function spawnParallel(
  requests: SpawnRequest[],
  ctx: SpawnContext,
): Promise<Array<{ task: string; result: string }>> {
  const maxConcurrent = ctx.agentRegistry.getConfig().maxConcurrent;
  const available = maxConcurrent - ctx.agentRegistry.getActiveRuns().length;
  if (available <= 0) {
    return requests.map((request) => ({
      task: request.task,
      result: `[spawn] Denied: Reached the concurrency limit of ${maxConcurrent}`,
    }));
  }

  const toRun = requests.slice(0, available);
  const rejected = requests.slice(available);
  if (rejected.length > 0) {
    console.log(
      `  Requested ${requests.length} sub-agents with a concurrency limit of ${maxConcurrent}. Running the first ${toRun.length}`,
    );
  }
  console.log(`\n  ┌─ Dispatching ${toRun.length} read-only sub-agents in parallel ─┐`);
  const results = await Promise.all(
    toRun.map(async (request, index) => ({
      task: request.task,
      result: await spawnAgent(request, ctx, index, true),
    })),
  );
  for (const request of rejected) {
    results.push({
      task: request.task,
      result: `[spawn] Denied: Skipped because the concurrency limit of ${maxConcurrent} was exceeded`,
    });
  }
  console.log(`  └─ Finished processing requests (${results.length}/${requests.length}) ─┘\n`);
  return results;
}
