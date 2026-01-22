/**
 * LangGraph StateGraph assembly for AgentOps.
 *
 * This module creates the main agent graph with:
 * - Router node for intent classification
 * - Log Analyzer node for log investigation
 * - Coding node for code analysis (read-only in Phase 1)
 *
 * Graph flow:
 * START -> router -> [log-analyzer | coding] -> router -> ... -> END
 *
 * The router decides which agent handles each turn, and agents return
 * to the router after completing their work. The graph ends when:
 * - An agent calls complete_task
 * - Loop detection triggers
 */

import { StateGraph, END, START } from "@langchain/langgraph";
import { AgentState } from "./state";
import type { AgentStateType } from "./state";
import { routerNode, END_MARKER } from "./nodes/router";
import { logAnalyzerNode } from "./nodes/log-analyzer";
import { codingAgentNode } from "./nodes/coding";
import { getCheckpointer } from "./checkpointer";

/**
 * Routing function called after the router node.
 *
 * Determines which node to execute next based on state:
 * - If currentAgent is END_MARKER or complete is true, go to END
 * - Otherwise, route to the specified agent
 */
function routeAfterRouter(state: AgentStateType): string {
  // Check for explicit end signal or completion
  if (state.currentAgent === END_MARKER || state.complete) {
    console.log("[Graph] Routing to END");
    return END;
  }

  // Route to specified agent, defaulting to log-analyzer
  const target = state.currentAgent || "log-analyzer";
  console.log(`[Graph] Routing to agent: ${target}`);
  return target;
}

/**
 * Routing function called after an agent node.
 *
 * Determines whether to return to router or end:
 * - If complete is true, go to END
 * - Otherwise, return to router for next iteration
 */
function routeAfterAgent(state: AgentStateType): string {
  if (state.complete) {
    console.log("[Graph] Agent completed task, routing to END");
    return END;
  }

  // Return to router for next iteration
  console.log("[Graph] Returning to router");
  return "router";
}

/**
 * Create the agent graph.
 *
 * This function builds and compiles the StateGraph with all nodes
 * and edges configured for the multi-agent routing pattern.
 *
 * The graph is compiled with a PostgreSQL checkpointer for durability,
 * enabling crash recovery and thread-based conversation persistence.
 *
 * @returns Promise resolving to compiled graph ready for invocation
 */
export async function createAgentGraph() {
  console.log("[Graph] Creating agent graph...");

  // Get the PostgreSQL checkpointer for state persistence
  const checkpointer = await getCheckpointer();

  const graph = new StateGraph(AgentState)
    // Add nodes
    .addNode("router", routerNode)
    .addNode("log-analyzer", logAnalyzerNode)
    .addNode("coding", codingAgentNode)

    // Entry point: start -> router
    .addEdge(START, "router")

    // Router conditionally routes to agents or END
    .addConditionalEdges("router", routeAfterRouter, {
      "log-analyzer": "log-analyzer",
      "coding": "coding",
      [END]: END,
    })

    // Agents conditionally return to router or END
    .addConditionalEdges("log-analyzer", routeAfterAgent, {
      router: "router",
      [END]: END,
    })
    .addConditionalEdges("coding", routeAfterAgent, {
      router: "router",
      [END]: END,
    });

  console.log("[Graph] Compiling graph with checkpointer...");
  return graph.compile({ checkpointer });
}

/**
 * Type for the compiled graph.
 * Since createAgentGraph is async, we need to unwrap the Promise.
 */
export type AgentGraph = Awaited<ReturnType<typeof createAgentGraph>>;

/**
 * Export graph creation utilities.
 */
export { routeAfterRouter, routeAfterAgent };
