/**
 * Coding Agent Node for LangGraph.
 *
 * This agent specializes in code analysis, debugging, and repairs.
 * Phase 1: Read-only tools only (no HITL complexity yet).
 * Phase 3 will add write tools with human approval.
 */

import { ChatAnthropic } from "@langchain/anthropic";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { ToolMessage } from "@langchain/core/messages";
import type { AgentStateType } from "../state";
import {
  readFileTool,
  findFilesTool,
  searchCodeTool,
  completeTaskTool,
  isCompletionResult,
} from "../tools";
import { codingSystemPrompt } from "../../prompts/codingPrompt";

/**
 * Lazy-initialized model for coding tasks.
 * Using Claude Sonnet for good balance of capability and speed.
 */
let _codingModel: ChatAnthropic | null = null;

function getCodingModel(): ChatAnthropic {
  if (!_codingModel) {
    _codingModel = new ChatAnthropic({
      model: "claude-sonnet-4-20250514",
      maxTokens: 4096,
    });
  }
  return _codingModel;
}

/**
 * Tools available to the coding agent.
 * Phase 1: Safe tools only (read-only).
 * Phase 3 will add: writeFileTool, shellCommandTool, dockerRestartTool
 */
const tools = [
  readFileTool,
  findFilesTool,
  searchCodeTool,
  completeTaskTool,
];

/**
 * Create the ReAct agent for coding tasks.
 *
 * The agent is created fresh each time to allow for dynamic system prompts
 * based on state (e.g., including log findings context).
 */
function createCodingAgent(logFindings: unknown | null) {
  const systemPrompt = codingSystemPrompt({ logFindings });

  return createReactAgent({
    llm: getCodingModel(),
    tools,
    messageModifier: systemPrompt,
  });
}

/**
 * Coding Agent Node function for the StateGraph.
 *
 * This node:
 * 1. Creates a ReAct agent with coding tools
 * 2. Passes log findings context if available
 * 3. Invokes the agent with current messages
 * 4. Processes tool results to extract state updates
 * 5. Returns state updates including new messages
 */
export async function codingAgentNode(
  state: AgentStateType
): Promise<Partial<AgentStateType>> {
  // Create agent with log findings context
  const agent = createCodingAgent(state.logFindings);

  // Invoke the agent with current messages
  const result = await agent.invoke({ messages: state.messages });

  // Start building state updates
  const stateUpdate: Partial<AgentStateType> = {
    messages: result.messages,
    currentAgent: "coding",
    // Reset loop detection counter - agent ran successfully
    iterWithoutProgress: 0,
  };

  // Process tool results to extract state changes
  // Look for completion signal in tool messages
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
export { createCodingAgent };
