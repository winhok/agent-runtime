import type { ToolDefinition, ToolExecutionContext } from "./registry.js";

export type PermissionLevel = "allow" | "ask" | "deny";

export interface PermissionDecision {
  level: PermissionLevel;
  reason: string;
}

export interface ApprovalRequest {
  tool: string;
  input: Record<string, unknown>;
  reason: string;
}

export type RequestApproval = (
  request: ApprovalRequest,
  abortSignal?: AbortSignal,
) => Promise<boolean>;

export type ToolPermissionPolicy = (
  tool: ToolDefinition,
  input: Record<string, unknown>,
  context: ToolExecutionContext,
) => PermissionDecision;

export function decideToolPermission(
  tool: ToolDefinition,
  _input: Record<string, unknown>,
): PermissionDecision {
  if (
    tool.capabilities.every(
      (capability) => capability === "read" || capability === "state" || capability === "delegate",
    )
  ) {
    return { level: "allow", reason: "Read-only tools, run-local state changes, and server-controlled delegation are allowed automatically" };
  }
  if (
    tool.capabilities.includes("write") ||
    tool.capabilities.includes("execute") ||
    tool.capabilities.includes("external")
  ) {
    return { level: "ask", reason: "This tool changes state and requires approval" };
  }
  return { level: "ask", reason: "This tool has an unknown risk and requires approval" };
}
