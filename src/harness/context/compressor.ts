import { generateText, type LanguageModel, type ModelMessage } from "ai";
import {
  isToolResultPart,
  textToolResultOutput,
  toolResultOutputToText,
} from "./tool-result-output.js";

function estimateTokens(messages: ModelMessage[]): number {
  let chars = 0;
  for (const msg of messages) {
    if (typeof msg.content === "string") {
      chars += msg.content.length;
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if ("text" in part && typeof part.text === "string") {
          chars += part.text.length;
        } else if ("output" in part) {
          chars += toolResultOutputToText(part.output).length;
        } else if ("input" in part) {
          chars +=
            String("toolName" in part ? part.toolName : "").length +
            String("toolCallId" in part ? part.toolCallId : "").length +
            JSON.stringify(part.input ?? {}).length;
        } else {
          chars += JSON.stringify(part).length;
        }
      }
    }
  }
  return Math.ceil(chars / 4);
}

const KEEP_RECENT_TOOL_RESULTS = 3;

export function microcompact(
  messages: ModelMessage[],
  clearableTools: ReadonlySet<string> = new Set(),
): {
  messages: ModelMessage[];
  cleared: number;
} {
  let cleared = 0;
  const toolResultIndices: number[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;
    if (msg.role === "tool") {
      toolResultIndices.push(i);
    }
  }

  const toClear = toolResultIndices.slice(
    0,
    Math.max(0, toolResultIndices.length - KEEP_RECENT_TOOL_RESULTS),
  );

  const result = messages.map((msg, idx) => {
    if (!toClear.includes(idx)) return msg;
    if (msg.role !== "tool") return msg;

    const toolName = msg.content.find(isToolResultPart)?.toolName ?? "unknown";
    if (!clearableTools.has(toolName)) return msg;

    cleared++;
    return {
      ...msg,
      content: msg.content.map((part) =>
        isToolResultPart(part)
          ? { ...part, output: textToolResultOutput("[tool result cleared]") }
          : part,
      ),
    };
  });

  return { messages: result, cleared };
}

const COMPRESS_PROMPT = `Condense the conversation between the agent and the user into a structured summary so the conversation can continue.

Use the sections below in order. Fill in every section and use the equivalent of "None" for an empty section.

## User intent
(What the user wants to accomplish)

## Completed actions
(Which tools the agent called and what they returned)

## Key findings
(Important details from files, searches, and command output)

## Current state
(Where the conversation stands and what remains unfinished)

## Details to retain
(Specific file paths, variable names, configuration values, error messages, and other essential details)

- Write the summary in the original language of the conversation, including the section headings.
- Preserve file paths, UUIDs, versions, tool names, tool call IDs (toolCallId), and arguments verbatim, without translation or rewriting.
- Keep specific, actionable information.
- Preserve unfinished work, failure reasons, user constraints, and next steps. Clearly mark planned actions as pending.`;

const CONTEXT_TOKEN_THRESHOLD = 300;
const KEEP_RECENT_MESSAGES = 6;

export interface SummarizeOptions {
  thresholdTokens?: number;
  keepRecentMessages?: number;
  maxOutputTokens?: number;
}

export interface CompactionResult {
  messages: ModelMessage[];
  summary: string;
  compressedCount: number;
}

export class CompactionCircuitBreaker {
  private failures = 0;

  constructor(readonly maxFailures = 3) {}

  get isOpen(): boolean {
    return this.failures >= this.maxFailures;
  }

  recordSuccess(): void {
    this.failures = 0;
  }

  recordFailure(): void {
    this.failures += 1;
  }
}

export function serializeMessageForCompaction(message: ModelMessage): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((rawPart) => {
      const part = rawPart as unknown as Record<string, unknown>;
      if (part.type === "text" && typeof part.text === "string") return part.text;
      if (part.type === "tool-call") {
        return `[tool-call name=${safeIdentifier(part.toolName)} toolCallId=${safeIdentifier(part.toolCallId)}] ${JSON.stringify(part.input ?? {})}`;
      }
      if (part.type === "tool-result" && "output" in part) {
        return `[tool-result name=${safeIdentifier(part.toolName)} toolCallId=${safeIdentifier(part.toolCallId)}] ${toolResultOutputToText(part.output as Parameters<typeof toolResultOutputToText>[0])}`;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function safeIdentifier(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "unknown";
}

export async function summarize(
  model: LanguageModel,
  messages: ModelMessage[],
  existingSummary?: string,
  options: SummarizeOptions = {},
): Promise<CompactionResult> {
  const tokenEstimate = estimateTokens(messages);
  const thresholdTokens = options.thresholdTokens ?? CONTEXT_TOKEN_THRESHOLD;
  const keepRecentMessages = options.keepRecentMessages ?? KEEP_RECENT_MESSAGES;
  const maxOutputTokens = options.maxOutputTokens ?? 4_000;
  if (tokenEstimate < thresholdTokens || messages.length <= keepRecentMessages) {
    return { messages, summary: existingSummary || "", compressedCount: 0 };
  }

  const splitIdx = Math.max(0, messages.length - keepRecentMessages);

  let alignedIdx = splitIdx;
  while (alignedIdx > 0 && messages[alignedIdx]?.role !== "user") {
    alignedIdx--;
  }
  if (alignedIdx === 0) {
    return { messages, summary: existingSummary || "", compressedCount: 0 };
  }

  const toCompress = messages.slice(0, alignedIdx);
  const toKeep = messages.slice(alignedIdx);

  const conversationText = toCompress
    .map((msg) => {
      const content = serializeMessageForCompaction(msg);
      return content ? `**${msg.role}**: ${content}` : "";
    })
    .filter(Boolean)
    .join("\n\n");

  if (!conversationText.trim()) {
    return { messages, summary: existingSummary || "", compressedCount: 0 };
  }

  const userPrompt = existingSummary
    ? `## Previous summary\n\n${existingSummary}\n\n## New conversation to summarize\n\n${conversationText}`
    : conversationText;

  const { text, finishReason } = await generateText({
    model,
    system: `${COMPRESS_PROMPT}\n- Limit the summary to ${maxOutputTokens} tokens.`,
    prompt: userPrompt,
    maxOutputTokens,
  });
  if (finishReason !== "stop") {
    throw new Error(
      `Compaction ended with ${finishReason} before a complete summary was confirmed`,
    );
  }
  const summary = text.trim();
  if (!summary) throw new Error("Compaction returned an empty summary");

  const summaryMessage: ModelMessage = {
    role: "user",
    content: `<compacted-summary>\n${summary}\n</compacted-summary>`,
  };
  const newMessages: ModelMessage[] = [summaryMessage, ...toKeep];
  if (estimateTokens(newMessages) >= tokenEstimate) {
    throw new Error("Compaction made no token progress");
  }
  return { messages: newMessages, summary, compressedCount: toCompress.length };
}

export function pruneOldestContext(
  messages: ModelMessage[],
  targetTokens: number,
  existingSummary?: string,
): CompactionResult {
  let keepFrom = -1;
  for (let index = 1; index < messages.length; index += 1) {
    if (messages[index]?.role !== "user") continue;
    if (estimateTokens(messages.slice(index)) <= targetTokens) {
      keepFrom = index;
      break;
    }
  }
  if (keepFrom < 1) {
    return { messages, summary: existingSummary ?? "", compressedCount: 0 };
  }
  const summary = existingSummary?.trim()
    ? existingSummary
    : "Earlier messages were removed from the active context. The full record remains in the persisted session history.";
  return {
    messages: [
      {
        role: "user",
        content: `<compacted-summary kind="deterministic-prune">\n${summary}\n</compacted-summary>`,
      },
      ...messages.slice(keepFrom),
    ],
    summary,
    compressedCount: keepFrom,
  };
}

export { estimateTokens };
