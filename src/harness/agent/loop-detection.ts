import { createHash } from "node:crypto";

export interface ToolCallRecord {
  toolName: string;
  argsHash: string;
  timestamp: number;
}

export type DetectorKind = "generic_repeat" | "ping_pong" | "global_circuit_breaker";

export type DetectionResult =
  | { stuck: false }
  | {
      stuck: true;
      level: "warning" | "critical";
      detector: DetectorKind;
      count: number;
      message: string;
    };

const HISTORY_SIZE = 30;
const WARNING_THRESHOLD = 10;
const CRITICAL_THRESHOLD = 20;
const BREAKER_THRESHOLD = 30;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

function hash(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

export function hashToolCall(toolName: string, params: unknown): string {
  return `${toolName}:${hash(stableStringify(params))}`;
}

export class ToolLoopDetector {
  private history: ToolCallRecord[] = [];

  recordCall(toolName: string, params: unknown): void {
    this.history.push({
      toolName,
      argsHash: hashToolCall(toolName, params),
      timestamp: Date.now(),
    });
    if (this.history.length > HISTORY_SIZE) this.history.shift();
  }

  reset(): void {
    this.history.length = 0;
  }

  private getPingPongCount(currentHash: string): number {
    if (this.history.length < 3) return 0;

    const last = this.history[this.history.length - 1];
    if (!last) return 0;
    let otherHash: string | undefined;
    for (let i = this.history.length - 2; i >= 0; i--) {
      const r = this.history[i];
      if (!r) continue;
      if (r.argsHash !== last.argsHash) {
        otherHash = r.argsHash;
        break;
      }
    }
    if (!otherHash) return 0;

    let count = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      const expected = count % 2 === 0 ? last.argsHash : otherHash;
      const r = this.history[i];
      if (!r) continue;
      if (r.argsHash !== expected) break;
      count++;
    }

    if (currentHash === otherHash && count >= 2) return count + 1;
    return 0;
  }

  detect(toolName: string, params: unknown): DetectionResult {
    const argsHash = hashToolCall(toolName, params);

    if (this.history.length >= BREAKER_THRESHOLD) {
      return {
        stuck: true,
        level: "critical",
        detector: "global_circuit_breaker",
        count: this.history.length,
        message: `[Circuit breaker] This run reached ${this.history.length} tool calls and was stopped`,
      };
    }

    const pingPong = this.getPingPongCount(argsHash);
    if (pingPong >= CRITICAL_THRESHOLD) {
      return {
        stuck: true,
        level: "critical",
        detector: "ping_pong",
        count: pingPong,
        message: `[Circuit breaker] Detected a ping-pong loop (${pingPong} alternations) and stopped the run`,
      };
    }
    if (pingPong >= WARNING_THRESHOLD) {
      return {
        stuck: true,
        level: "warning",
        detector: "ping_pong",
        count: pingPong,
        message: `[Warning] Detected a ping-pong loop (${pingPong} alternations). Try a different approach`,
      };
    }

    const recentCount = this.history.filter(
      (h) => h.toolName === toolName && h.argsHash === argsHash,
    ).length;

    if (recentCount >= CRITICAL_THRESHOLD) {
      return {
        stuck: true,
        level: "critical",
        detector: "generic_repeat",
        count: recentCount,
        message: `[Circuit breaker] ${toolName} was called ${recentCount} times with the same arguments, so the run was stopped`,
      };
    }
    if (recentCount >= WARNING_THRESHOLD) {
      return {
        stuck: true,
        level: "warning",
        detector: "generic_repeat",
        count: recentCount,
        message: `[Warning] ${toolName} was called ${recentCount} times with the same arguments. You may be stuck in a loop`,
      };
    }

    return { stuck: false };
  }
}

const defaultDetector = new ToolLoopDetector();

export const recordCall = (toolName: string, params: unknown): void =>
  defaultDetector.recordCall(toolName, params);

export const resetHistory = (): void => defaultDetector.reset();

export const detect = (toolName: string, params: unknown): DetectionResult =>
  defaultDetector.detect(toolName, params);
