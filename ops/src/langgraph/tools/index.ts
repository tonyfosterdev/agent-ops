/**
 * LangGraph-compatible tools index.
 *
 * Re-exports all tools for convenient imports.
 */

// Loki log query tools
export {
  lokiQueryTool,
  lokiLabelsTool,
  lokiLabelValuesTool,
  lokiTools,
} from "./loki-tools";

// File operation tools (read-only for Phase 1)
export {
  readFileTool,
  findFilesTool,
  searchCodeTool,
  fileTools,
} from "./file-tools";

// State mutation tools
export {
  reportFindingsTool,
  completeTaskTool,
  stateTools,
  isCompletionResult,
  isFindingsResult,
} from "./state-tools";

// Shell execution tools (requires HITL approval)
export {
  shellCommandRequestTool,
  shellTools,
  validateShellCommand,
  executeShellCommand,
  shellExecuteInputSchema,
  isApprovalNeeded,
  isValidationError,
  type ShellExecuteInput,
  type ShellExecuteResult,
} from "./shell-execute";

// Write file tools (requires HITL approval)
export {
  writeFileRequestTool,
  writeFileTools,
  executeWriteFile,
  writeFileInputSchema,
  isWriteApprovalNeeded,
  type WriteFileInput,
  type WriteFileResult,
} from "./write-file";

// Docker restart tools (requires HITL approval)
export {
  dockerRestartRequestTool,
  dockerRestartTools,
  executeDockerRestart,
  dockerRestartInputSchema,
  isDockerRestartApprovalNeeded,
  type DockerRestartInput,
  type DockerRestartResult,
} from "./docker-restart";

// Dangerous tool wrapper utilities
export {
  createDangerousToolHandler,
  isPendingApproval,
  isSuccessResult,
  isErrorResult,
  isRejectedResult,
  type ValidationResult,
  type DangerousToolResult,
} from "./dangerous-tool-wrapper";
