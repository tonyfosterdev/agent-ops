/**
 * Log Analyzer Agent Node for LangGraph.
 *
 * This agent specializes in log parsing, pattern detection, and diagnostics
 * using Grafana Loki. It uses the createReactAgent pattern for tool calling.
 */

import { ChatAnthropic } from "@langchain/anthropic";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { AIMessage, ToolMessage } from "@langchain/core/messages";
import type { AgentStateType, LogFindings } from "../state";
import {
  lokiQueryTool,
  lokiLabelsTool,
  lokiLabelValuesTool,
  reportFindingsTool,
  completeTaskTool,
  isCompletionResult,
  isFindingsResult,
} from "../tools";
import { logAnalyzerSystemPrompt } from "../../prompts/logAnalyzerPrompt";

/**
 * Lazy-initialized model for log analysis.
 * Using Claude Sonnet for good balance of capability and speed.
 */
let _logAnalyzerModel: ChatAnthropic | null = null;

function getLogAnalyzerModel(): ChatAnthropic {
  if (!_logAnalyzerModel) {
    _logAnalyzerModel = new ChatAnthropic({
      model: "claude-sonnet-4-20250514",
      maxTokens: 4096,
    });
  }
  return _logAnalyzerModel;
}

/**
 * Tools available to the log analyzer agent.
 * All are safe (read-only) tools that don't require human approval.
 */
const tools = [
  lokiQueryTool,
  lokiLabelsTool,
  lokiLabelValuesTool,
  reportFindingsTool,
  completeTaskTool,
];

/**
 * Create the ReAct agent for log analysis.
 *
 * The agent is created fresh each time to allow for dynamic system prompts
 * based on state (e.g., needsClarification flag).
 */
function createLogAnalyzerAgent(needsClarification: boolean = false) {
  const systemPrompt = logAnalyzerSystemPrompt({ needsClarification });

  return createReactAgent({
    llm: getLogAnalyzerModel(),
    tools,
    messageModifier: systemPrompt,
  });
}

/**
 * Log Analyzer Node function for the StateGraph.
 *
 * This node:
 * 1. Creates a ReAct agent with log analysis tools
 * 2. Invokes the agent with current messages
 * 3. Processes tool results to extract state updates
 * 4. Returns state updates including new messages
 */
export async function logAnalyzerNode(
  state: AgentStateType
): Promise<Partial<AgentStateType>> {
  // Create agent with appropriate system prompt
  const agent = createLogAnalyzerAgent(false);

  // Invoke the agent with current messages
  const result = await agent.invoke({ messages: state.messages });

  // Start building state updates
  const stateUpdate: Partial<AgentStateType> = {
    messages: result.messages,
    currentAgent: "log-analyzer",
    // Reset loop detection counter - agent ran successfully
    iterWithoutProgress: 0,
  };

  // Process tool results to extract state changes
  // Look for completion or findings signals in tool messages
  for (const message of result.messages) {
    if (message instanceof ToolMessage) {
      try {
        const content =
          typeof message.content === "string"
            ? JSON.parse(message.content)
            : message.content;

        // Check for completion signal
        if (isCompletionResult(content)) {
          stateUpdate.complete = true;
          stateUpdate.completionType = "agent_completed";
          stateUpdate.taskSummary = content.taskSummary;
        }

        // Check for findings signal
        if (isFindingsResult(content)) {
          stateUpdate.logFindings = content.findings as LogFindings;
        }
      } catch {
        // Not JSON or not a state-changing tool result
        continue;
      }
    }
  }

  return stateUpdate;
}

/**
 * Export the node and related utilities.
 */
export { createLogAnalyzerAgent };
