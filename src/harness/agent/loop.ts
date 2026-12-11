import {
  type LanguageModel,
  type LanguageModelResponseMetadata,
  type LanguageModelUsage,
  type ModelMessage,
  streamText,
} from "ai";
import type { LocalTraceRecorder } from "../trace/recorder.js";
import {
  normalizeUsage,
  type StepUsage,
  type UsageRecorder,
} from "../usage/tracker.js";
import type {
  AgentEventSink,
  AgentLoopResult,
  AgentLoopStats,
  AgentLoopTermination,
} from "./events.js";
import { ToolLoopDetector } from "./loop-detection.js";
import { calculateDelay, isRetryable, sleep } from "./retry.js";
import type { AgentToolRuntime, AgentToolSelection } from "./tool-runtime.js";

import type { AgentGuardrails } from "../guardrails/index.js";
import { runGuardedLoop } from "../guardrails/runner.js";

const MAX_STEPS = 50;
const MAX_RETRIES = 3;

export interface AgentLoopOptions {
  guardrails?: AgentGuardrails;
  model: LanguageModel;
  toolRuntime: AgentToolRuntime;
  toolSelection?: AgentToolSelection;
  messages: ModelMessage[];
  system: string;
  tracker?: UsageRecorder;
  /** Run-local context compaction only. Must not persist or publish candidate content. */
  prepareNextStep?: (
    messages: ModelMessage[],
    usage: StepUsage,
    responseMessages: ModelMessage[],
    needsFollowUp: boolean,
  ) => void | Promise<void>;
  onStepUsage?: (
    usage: StepUsage,
    responseMessages: ModelMessage[],
    needsFollowUp: boolean,
  ) => void | Promise<void>;
  trace?: LocalTraceRecorder;
  eventSink?: AgentEventSink;
  maxSteps?: number;
  maxRetries?: number;
  abortSignal?: AbortSignal;
  forceFinalStep?: boolean;
  /** Overrides the instruction on the forced final step when forceFinalStep is enabled. */
  finalStepPrompt?: string;
}

export function agentLoop(options: AgentLoopOptions): Promise<AgentLoopResult> {
  return options.guardrails
    ? runGuardedLoop(options, runAgentLoopCore)
    : runAgentLoopCore(options);
}

const EMPTY_USAGE: StepUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

async function runAgentLoopCore({
  model,
  toolRuntime,
  toolSelection,
  messages,
  system,
  tracker,
  onStepUsage,
  prepareNextStep,
  trace,
  eventSink,
  maxSteps = MAX_STEPS,
  maxRetries = MAX_RETRIES,
  abortSignal,
  forceFinalStep = false,
  finalStepPrompt = "You have gathered enough information. Provide a written summary without calling any more tools.",
}: AgentLoopOptions): Promise<AgentLoopResult> {
  let step = 0;
  let toolCalls = 0;
  let retries = 0;
  let finalText = "";
  let termination: AgentLoopTermination | undefined;
  const totalUsage = { ...EMPTY_USAGE };
  const appendedMessages: ModelMessage[] = [];
  const loopDetector = new ToolLoopDetector();

  const emit = async (event: Parameters<AgentEventSink>[0]) => {
    await eventSink?.(event);
  };

  await emit({ type: "run_started", maxSteps });

  try {
    while (step < maxSteps) {
      abortSignal?.throwIfAborted();
      step++;
      const isLastStep = forceFinalStep && step === maxSteps;
      if (isLastStep) {
        const finalInstruction: ModelMessage = {
          role: "user",
          content: finalStepPrompt,
        };
        messages.push(finalInstruction);
        appendedMessages.push(finalInstruction);
      }
      await emit({ type: "step_started", step });

      await trace?.recordStepStarted({ step, system, messages });

      let hasToolCall = false;
      let fullText = "";
      let shouldBreak = false;
      let stepResponse: LanguageModelResponseMetadata | undefined;
      let stepUsage: LanguageModelUsage | undefined;

      for (let attempt = 1; ; attempt++) {
        try {
          const result = streamText({
            model,
            system,
            tools: toolRuntime.getTools(toolSelection),
            toolChoice: isLastStep ? "none" : "auto",
            messages,
            maxRetries: 0,
            ...(abortSignal ? { abortSignal } : {}),
            providerOptions: { openai: { parallelToolCalls: true } },
            onError: () => {},
          });

          for await (const part of result.stream) {
            switch (part.type) {
              case "text-delta":
                await emit({ type: "text_delta", step, text: part.text });
                fullText += part.text;
                break;

              case "tool-call": {
                hasToolCall = true;
                toolCalls++;
                await emit({
                  type: "tool_started",
                  step,
                  toolCallId: part.toolCallId,
                  tool: part.toolName,
                  input: part.input,
                });

                const detection = loopDetector.detect(
                  part.toolName,
                  part.input,
                );
                if (detection.stuck) {
                  await emit({
                    type: "loop_detected",
                    step,
                    level: detection.level,
                    message: detection.message,
                  });
                  if (detection.level === "critical") {
                    shouldBreak = true;
                  } else {
                    const warningMessage: ModelMessage = {
                      role: "user",
                      content: `[System reminder] ${detection.message}. Try a different approach and avoid repeating the same action.`,
                    };
                    messages.push(warningMessage);
                    appendedMessages.push(warningMessage);
                  }
                }
                loopDetector.recordCall(part.toolName, part.input);
                break;
              }

              case "tool-result": {
                const output =
                  typeof part.output === "string"
                    ? part.output
                    : JSON.stringify(part.output);
                await emit({
                  type: "tool_finished",
                  step,
                  toolCallId: part.toolCallId,
                  tool: part.toolName,
                  output,
                });
                break;
              }

              case "tool-error":
                await emit({
                  type: "tool_failed",
                  step,
                  toolCallId: part.toolCallId,
                  tool: part.toolName,
                  error: part.error,
                });
                break;
            }
          }

          abortSignal?.throwIfAborted();
          const finalStep = await result.finalStep;
          stepResponse = finalStep.response;
          stepUsage = await result.usage;
          break;
        } catch (error) {
          abortSignal?.throwIfAborted();
          await trace?.recordAttemptError(step, attempt, error);
          if (attempt > maxRetries || !isRetryable(error)) throw error;
          const delay = calculateDelay(attempt);
          retries++;
          await emit({
            type: "retry_scheduled",
            step,
            attempt,
            maxRetries,
            delayMs: delay,
            error,
          });
          await sleep(delay);
          hasToolCall = false;
          fullText = "";
          shouldBreak = false;
        }
      }
      if (shouldBreak) {
        finalText = fullText;
        termination = "loop_detected";
        break;
      }

      if (!stepResponse || !stepUsage) {
        throw new Error(
          "Model step completed without response metadata or usage",
        );
      }

      const responseMessages = stepResponse.messages;
      messages.push(...responseMessages);
      appendedMessages.push(...responseMessages);

      const modelId = typeof model === "string" ? model : model.modelId;
      const normalizedUsage = normalizeUsage(stepUsage);
      totalUsage.inputTokens += normalizedUsage.inputTokens;
      totalUsage.outputTokens += normalizedUsage.outputTokens;
      totalUsage.cacheReadTokens += normalizedUsage.cacheReadTokens;
      totalUsage.cacheWriteTokens += normalizedUsage.cacheWriteTokens;
      await trace?.recordStepCompleted({
        step,
        text: fullText,
        outputMessages: responseMessages,
        usage: normalizedUsage,
      });
      const stepRecord = tracker?.record(modelId, normalizedUsage);
      await prepareNextStep?.(
        messages,
        normalizedUsage,
        responseMessages,
        hasToolCall,
      );
      await onStepUsage?.(normalizedUsage, responseMessages, hasToolCall);

      if (
        stepRecord?.cost !== undefined &&
        stepRecord.currency !== undefined &&
        (stepRecord.cacheReadTokens > 0 || stepRecord.cacheWriteTokens > 0)
      ) {
        await emit({
          type: "cache_usage",
          step,
          cacheReadTokens: stepRecord.cacheReadTokens,
          cacheWriteTokens: stepRecord.cacheWriteTokens,
          cost: stepRecord.cost,
          currency: stepRecord.currency,
        });
      }
      finalText = fullText;
      await emit({ type: "step_finished", step, text: fullText, hasToolCall });
      if (!hasToolCall) {
        termination = "completed";
        break;
      }

      await emit({ type: "step_continuing", step });
    }
    termination ??= "max_steps";
  } catch (error) {
    await emit({ type: "run_failed", error });
    throw error;
  }

  const stats: AgentLoopStats = {
    steps: step,
    toolCalls,
    retries,
    usage: totalUsage,
  };
  const result: AgentLoopResult = {
    appendedMessages,
    text: finalText,
    termination,
    stats,
  };
  await emit({ type: "run_finished", result });
  return result;
}

export type {
  AgentEvent,
  AgentEventSink,
  AgentLoopResult,
  AgentLoopStats,
  AgentLoopTermination,
} from "./events.js";
