/**
 * Router Node for LangGraph.
 *
 * The router decides which agent should handle the next turn.
 * It uses a priority-based approach:
 * 1. Completion check - if task is done, end
 * 2. Loop detection - if stuck, force end
 * 3. Sticky behavior - keep current agent if in progress
 * 4. LLM classification - use fast model to classify intent
 */

import { ChatAnthropic } from "@langchain/anthropic";
import { z } from "zod";
import { trace, SpanStatusCode } from "@opentelemetry/api";
import type { AgentStateType } from "../state";
import { ROUTER_SYSTEM_PROMPT } from "../../prompts/routerPrompt";

const tracer = trace.getTracer("langgraph");

/**
 * Lazy-initialized model for routing decisions.
 * Using Claude Haiku for quick classification.
 */
let _routerModel: ChatAnthropic | null = null;

function getRouterModel(): ChatAnthropic {
  if (!_routerModel) {
    _routerModel = new ChatAnthropic({
      model: "claude-3-5-haiku-20241022",
      maxTokens: 256,
    });
  }
  return _routerModel;
}

/**
 * Schema for routing classification output.
 */
const routingSchema = z.object({
  agent: z.enum(["log-analyzer", "coding", "unclear"]),
  confidence: z.number().min(0).max(1),
  reason: z.string(),
});

/**
 * Confidence threshold for routing decisions.
 * Below this threshold, we default to the safer agent.
 */
const CONFIDENCE_THRESHOLD = 0.7;

/**
 * Maximum iterations without progress before forcing completion.
 */
const MAX_ITERATIONS_WITHOUT_PROGRESS = 3;

/**
 * Special marker to indicate the graph should end.
 */
export const END_MARKER = "__end__";

/**
 * Extract user input from the last message.
 */
function extractUserInput(state: AgentStateType): string {
  if (state.messages.length === 0) {
    return "";
  }

  const lastMessage = state.messages[state.messages.length - 1];

  if (typeof lastMessage.content === "string") {
    return lastMessage.content;
  }

  // Handle array content (multi-modal messages)
  if (Array.isArray(lastMessage.content)) {
    return lastMessage.content
      .filter((block): block is { type: "text"; text: string } =>
        typeof block === "object" && block !== null && block.type === "text"
      )
      .map((block) => block.text)
      .join("\n");
  }

  return JSON.stringify(lastMessage.content);
}

/**
 * Router Node function for the StateGraph.
 *
 * This node implements a priority-based routing strategy:
 * 1. If complete flag is set, route to end
 * 2. If loop detection triggers, force end
 * 3. If an agent is already running, stay with it (sticky)
 * 4. Otherwise, use LLM to classify intent
 */
export async function routerNode(
  state: AgentStateType
): Promise<Partial<AgentStateType>> {
  const userInput = extractUserInput(state);

  return tracer.startActiveSpan(
    "langgraph.router.classify",
    {
      attributes: {
        "langgraph.router.input_length": userInput.length,
        "langgraph.router.has_history": state.messages.length > 1,
      },
    },
    async (span): Promise<Partial<AgentStateType>> => {
      // Priority 1: Check if task is already complete
      if (state.complete) {
        console.log("[Router] Task already complete, routing to end");
        span.setAttributes({
          "langgraph.router.selected_agent": END_MARKER,
          "langgraph.router.method": "completion",
          "langgraph.router.reason": "task_already_complete",
        });
        span.setStatus({ code: SpanStatusCode.OK });
        span.end();
        return { currentAgent: END_MARKER };
      }

      // Priority 2: Loop detection - prevent infinite loops
      if (state.iterWithoutProgress >= MAX_ITERATIONS_WITHOUT_PROGRESS) {
        console.log(
          `[Router] Loop detected (${state.iterWithoutProgress} iterations without progress), forcing completion`
        );
        span.setAttributes({
          "langgraph.router.selected_agent": END_MARKER,
          "langgraph.router.method": "loop_detection",
          "langgraph.router.reason": `loop_detected_after_${state.iterWithoutProgress}_iterations`,
        });
        span.setStatus({ code: SpanStatusCode.OK });
        span.end();
        return {
          complete: true,
          completionType: "forced_loop_detection",
          currentAgent: END_MARKER,
          taskSummary: {
            summary: "Task ended due to loop detection - no progress after multiple iterations",
            success: false,
          },
        };
      }

      // Priority 3: Sticky behavior - keep current agent if already running
      // This prevents unnecessary agent switching mid-task
      if (state.currentAgent && state.messages.length > 1) {
        console.log(
          `[Router] Keeping current agent: ${state.currentAgent} (sticky behavior)`
        );
        span.setAttributes({
          "langgraph.router.selected_agent": state.currentAgent,
          "langgraph.router.method": "sticky",
          "langgraph.router.reason": "continuing_current_agent",
        });
        span.setStatus({ code: SpanStatusCode.OK });
        span.end();
        return {
          iterWithoutProgress: state.iterWithoutProgress + 1,
        };
      }

      // Priority 4: LLM classification for initial routing
      if (!userInput) {
        console.log("[Router] No user input, defaulting to log-analyzer");
        span.setAttributes({
          "langgraph.router.selected_agent": "log-analyzer",
          "langgraph.router.method": "llm",
          "langgraph.router.reason": "no_user_input_default",
        });
        span.setStatus({ code: SpanStatusCode.OK });
        span.end();
        return {
          currentAgent: "log-analyzer",
          iterWithoutProgress: state.iterWithoutProgress + 1,
        };
      }

      try {
        console.log("[Router] Classifying user intent with LLM...");

        const response = await getRouterModel().invoke([
          { role: "system", content: ROUTER_SYSTEM_PROMPT },
          { role: "user", content: userInput },
        ]);

        // Extract the text content from the response
        const responseText =
          typeof response.content === "string"
            ? response.content
            : Array.isArray(response.content)
              ? response.content
                  .filter((block): block is { type: "text"; text: string } =>
                    typeof block === "object" && block !== null && block.type === "text"
                  )
                  .map((block) => block.text)
                  .join("")
              : JSON.stringify(response.content);

        // Try to parse the JSON response
        const parsed = routingSchema.parse(JSON.parse(responseText));

        console.log(
          `[Router] Classification: ${parsed.agent} (confidence: ${parsed.confidence}, reason: ${parsed.reason})`
        );

        // If confidence is too low, default to safer agent
        if (parsed.confidence < CONFIDENCE_THRESHOLD) {
          console.log(
            `[Router] Low confidence (${parsed.confidence} < ${CONFIDENCE_THRESHOLD}), defaulting to log-analyzer`
          );
          span.setAttributes({
            "langgraph.router.selected_agent": "log-analyzer",
            "langgraph.router.confidence": parsed.confidence,
            "langgraph.router.method": "llm",
            "langgraph.router.reason": `low_confidence: ${parsed.reason}`,
          });
          span.setStatus({ code: SpanStatusCode.OK });
          span.end();
          return {
            currentAgent: "log-analyzer",
            iterWithoutProgress: state.iterWithoutProgress + 1,
          };
        }

        // Route based on classification
        const targetAgent = parsed.agent === "unclear" ? "log-analyzer" : parsed.agent;

        span.setAttributes({
          "langgraph.router.selected_agent": targetAgent,
          "langgraph.router.confidence": parsed.confidence,
          "langgraph.router.method": "llm",
          "langgraph.router.reason": parsed.reason,
        });
        span.setStatus({ code: SpanStatusCode.OK });
        span.end();

        return {
          currentAgent: targetAgent,
          iterWithoutProgress: state.iterWithoutProgress + 1,
        };
      } catch (error) {
        // Fallback to log-analyzer on any error
        console.error("[Router] Classification failed, defaulting to log-analyzer:", error);
        span.setAttributes({
          "langgraph.router.selected_agent": "log-analyzer",
          "langgraph.router.method": "llm",
          "langgraph.router.reason": "classification_error_fallback",
        });
        span.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error).message });
        span.recordException(error as Error);
        span.end();
        return {
          currentAgent: "log-analyzer",
          iterWithoutProgress: state.iterWithoutProgress + 1,
        };
      }
    }
  );
}

/**
 * Export the router and related utilities.
 */
export { CONFIDENCE_THRESHOLD, MAX_ITERATIONS_WITHOUT_PROGRESS };
