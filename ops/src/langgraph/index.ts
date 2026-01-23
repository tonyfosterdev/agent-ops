/**
 * LangGraph implementation index.
 *
 * This module provides the LangGraph-based agent framework for AgentOps.
 * It's designed to run in parallel with the existing Inngest implementation
 * during the migration period.
 *
 * Main exports:
 * - createAgentGraph: Factory function to create the compiled StateGraph
 * - AgentState: State annotation for type-safe state management
 * - streamAgentResponse: Async generator for SSE streaming
 * - langgraphApp: Hono app with LangGraph routes
 * - Individual tools and nodes for testing and customization
 */

// State schema
export { AgentState, type AgentStateType, type LogFindings, type TaskSummary, type CompletionType } from "./state";

// Graph creation
export { createAgentGraph, type AgentGraph, routeAfterRouter, routeAfterAgent } from "./graph";

// Checkpointer (for cleanup during shutdown)
export { getCheckpointer, closeCheckpointer } from "./checkpointer";

// Streaming
export {
  streamAgentResponse,
  type StreamEvent,
  type RunStartedData,
  type AgentSwitchedData,
  type MessageCompleteData,
  type ToolCalledData,
  type HitlRequestedData,
  type HitlResolvedData,
  type RunCompletedData,
  type RunFailedData,
} from "./streaming";

// Server routes
export { langgraphApp, cleanupLangGraph } from "./server";

// Node functions
export {
  logAnalyzerNode,
  createLogAnalyzerAgent,
  codingAgentNode,
  createCodingAgent,
  routerNode,
  END_MARKER,
  CONFIDENCE_THRESHOLD,
  MAX_ITERATIONS_WITHOUT_PROGRESS,
} from "./nodes";

// Tools
export {
  // Loki tools
  lokiQueryTool,
  lokiLabelsTool,
  lokiLabelValuesTool,
  lokiTools,
  // File tools
  readFileTool,
  findFilesTool,
  searchCodeTool,
  fileTools,
  // State tools
  reportFindingsTool,
  completeTaskTool,
  stateTools,
  isCompletionResult,
  isFindingsResult,
} from "./tools";
