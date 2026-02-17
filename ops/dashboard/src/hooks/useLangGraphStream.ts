/**
 * useLangGraphStream - Custom hook for LangGraph SSE streaming.
 *
 * This hook provides a React-friendly interface to the LangGraph streaming API.
 * It consumes SSE events from /api/langgraph/chat and maintains:
 * - Message history with real-time updates
 * - Streaming status (ready/streaming/error)
 * - HITL approval requests
 * - Error state
 *
 * ## Event Types Handled
 * - run.started: Agent run begins
 * - agent.switched: Router changed active agent
 * - message.complete: Full assistant message ready
 * - tool.called: Tool was invoked (with input or result)
 * - hitl.requested: Approval needed for dangerous operation
 * - hitl.resolved: Approval was given or denied
 * - run.completed: Agent run finished successfully
 * - run.failed: Agent run failed with error
 *
 * ## Usage
 *
 * ```tsx
 * function Chat({ userId }) {
 *   const {
 *     messages,
 *     status,
 *     hitlRequest,
 *     error,
 *     sendMessage,
 *     approveToolCall,
 *     denyToolCall,
 *     clearError,
 *   } = useLangGraphStream(userId);
 *
 *   return (
 *     <div>
 *       <MessageList messages={messages} />
 *       {hitlRequest && <ApprovalUI onApprove={approveToolCall} onDeny={denyToolCall} />}
 *       <input onSubmit={sendMessage} />
 *     </div>
 *   );
 * }
 * ```
 */

import { useState, useCallback, useRef, useEffect } from "react";

/**
 * Message structure for chat display.
 */
export interface LangGraphMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  agentName?: string | null;
  timestamp: Date;
  /** Tool calls associated with this message */
  toolCalls?: ToolCallInfo[];
}

/**
 * Tool call information for display.
 */
export interface ToolCallInfo {
  id: string;
  toolName: string;
  toolInput?: Record<string, unknown>;
  toolResult?: string;
  status: "pending" | "executing" | "completed" | "awaiting-approval";
}

/**
 * HITL approval request structure.
 */
export interface LangGraphHitlRequest {
  requestId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  reason: string;
  riskLevel: string;
  status: "pending" | "approved" | "denied";
  expiresAt?: string;
}

/**
 * Connection status.
 */
export type StreamStatus = "ready" | "streaming" | "error";

/**
 * Runtime configuration type (set by docker-entrypoint.sh or dev fallback).
 */
interface RuntimeConfig {
  apiUrl: string;
}

/**
 * Get runtime configuration.
 */
function getConfig(): RuntimeConfig {
  const windowConfig = (window as unknown as { __AGENTOPS_CONFIG__?: RuntimeConfig })
    .__AGENTOPS_CONFIG__;

  return {
    apiUrl: windowConfig?.apiUrl ?? "/api",
  };
}

/**
 * Generate a simple unique ID.
 * Uses crypto.randomUUID when available, falls back to timestamp + random.
 */
function generateId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
}

/**
 * Find the last index of an element matching the predicate.
 * Polyfill for Array.findLastIndex (ES2023).
 */
function findLastIndex<T>(array: T[], predicate: (item: T) => boolean): number {
  for (let i = array.length - 1; i >= 0; i--) {
    if (predicate(array[i])) {
      return i;
    }
  }
  return -1;
}

/**
 * Hook return type.
 */
export interface UseLangGraphStreamResult {
  /** All messages in the conversation */
  messages: LangGraphMessage[];
  /** Current streaming status */
  status: StreamStatus;
  /** Active HITL request, if any */
  hitlRequest: LangGraphHitlRequest | null;
  /** Current error, if any */
  error: string | null;
  /** Current agent name */
  currentAgent: string | null;
  /** Send a message to the agent */
  sendMessage: (content: string) => Promise<void>;
  /** Approve a pending tool call */
  approveToolCall: (feedback?: string) => Promise<void>;
  /** Deny a pending tool call */
  denyToolCall: (feedback?: string) => Promise<void>;
  /** Clear the current error */
  clearError: () => void;
  /** Start a new thread (clears messages) */
  newThread: () => void;
}

/**
 * Custom hook for LangGraph SSE streaming.
 *
 * @param userId - User identifier for the session
 * @returns Object with messages, status, and control functions
 */
export function useLangGraphStream(userId: string): UseLangGraphStreamResult {
  const [messages, setMessages] = useState<LangGraphMessage[]>([]);
  const [status, setStatus] = useState<StreamStatus>("ready");
  const [hitlRequest, setHitlRequest] = useState<LangGraphHitlRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [currentAgent, setCurrentAgent] = useState<string | null>(null);

  // Persistent thread ID for the session
  const threadIdRef = useRef<string>(generateId());

  // Active EventSource for cleanup
  const abortControllerRef = useRef<AbortController | null>(null);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  /**
   * Send a message to the LangGraph agent.
   */
  const sendMessage = useCallback(
    async (content: string) => {
      // Add user message immediately
      const userMessage: LangGraphMessage = {
        id: generateId(),
        role: "user",
        content,
        timestamp: new Date(),
      };

      setMessages((prev) => [...prev, userMessage]);
      setStatus("streaming");
      setError(null);

      // Abort any previous request
      abortControllerRef.current?.abort();
      abortControllerRef.current = new AbortController();

      const config = getConfig();
      const apiBase = config.apiUrl.endsWith("/")
        ? config.apiUrl.slice(0, -1)
        : config.apiUrl;

      try {
        const response = await fetch(`${apiBase}/langgraph/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            userMessage: { content },
            threadId: threadIdRef.current,
            userId,
          }),
          signal: abortControllerRef.current.signal,
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({ error: response.statusText }));
          throw new Error(errorData.error || `HTTP ${response.status}`);
        }

        const reader = response.body?.getReader();
        if (!reader) {
          throw new Error("No response body");
        }

        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });

          // Process complete SSE messages
          const lines = buffer.split("\n");
          buffer = lines.pop() || ""; // Keep incomplete line in buffer

          let eventType = "";
          let eventData = "";

          for (const line of lines) {
            if (line.startsWith("event:")) {
              eventType = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              eventData = line.slice(5).trim();
            } else if (line === "" && eventType && eventData) {
              // Process complete event
              try {
                const data = JSON.parse(eventData);
                processEvent(eventType, data);
              } catch (e) {
                console.warn("[useLangGraphStream] Failed to parse event data:", eventData);
              }
              eventType = "";
              eventData = "";
            }
          }
        }

        setStatus("ready");

        /**
         * Process a single SSE event.
         */
        function processEvent(event: string, data: unknown) {
          const payload = data as Record<string, unknown>;

          switch (event) {
            case "connected":
              // Connection established - no action needed
              break;

            case "run.started":
              // Run started - could show a status indicator
              break;

            case "agent.switched":
              setCurrentAgent(payload.currentAgent as string);
              break;

            case "message.complete": {
              const messageData = payload as {
                messageId: string;
                role: string;
                content: string;
                agentName: string | null;
              };

              // Create or update assistant message
              const messageId = messageData.messageId || generateId();

              setMessages((prev) => {
                // Check if we already have this message
                const existingIdx = prev.findIndex((m) => m.id === messageId);
                if (existingIdx >= 0) {
                  // Update existing message
                  const updated = [...prev];
                  updated[existingIdx] = {
                    ...updated[existingIdx],
                    content: messageData.content,
                    agentName: messageData.agentName,
                  };
                  return updated;
                }
                // Add new message
                return [
                  ...prev,
                  {
                    id: messageId,
                    role: "assistant" as const,
                    content: messageData.content,
                    agentName: messageData.agentName,
                    timestamp: new Date(),
                  },
                ];
              });
              break;
            }

            case "tool.called": {
              const toolData = payload as {
                toolCallId: string;
                toolName: string;
                toolInput?: Record<string, unknown>;
                toolResult?: string;
                agentName: string | null;
              };

              // Add or update tool call in the last assistant message
              setMessages((prev) => {
                const lastAssistantIdx = findLastIndex(prev, (m: LangGraphMessage) => m.role === "assistant");
                if (lastAssistantIdx >= 0) {
                  const updated = [...prev];
                  const lastMsg = { ...updated[lastAssistantIdx] };
                  const toolCalls = lastMsg.toolCalls ? [...lastMsg.toolCalls] : [];

                  // Find existing tool call by ID
                  const existingIdx = toolCalls.findIndex((tc) => tc.id === toolData.toolCallId);

                  if (existingIdx >= 0) {
                    // Update existing tool call (e.g., add result)
                    toolCalls[existingIdx] = {
                      ...toolCalls[existingIdx],
                      toolResult: toolData.toolResult,
                      status: toolData.toolResult ? "completed" : toolCalls[existingIdx].status,
                    };
                  } else {
                    // Add new tool call
                    toolCalls.push({
                      id: toolData.toolCallId,
                      toolName: toolData.toolName,
                      toolInput: toolData.toolInput,
                      toolResult: toolData.toolResult,
                      status: toolData.toolResult ? "completed" : "pending",
                    });
                  }

                  lastMsg.toolCalls = toolCalls;
                  lastMsg.agentName = toolData.agentName;
                  updated[lastAssistantIdx] = lastMsg;
                  return updated;
                }
                return prev;
              });
              break;
            }

            case "hitl.requested": {
              const hitlData = payload as {
                requestId: string;
                toolName: string;
                toolInput: Record<string, unknown>;
                reason: string;
                riskLevel: string;
                expiresAt?: string;
              };

              setHitlRequest({
                requestId: hitlData.requestId,
                toolName: hitlData.toolName,
                toolInput: hitlData.toolInput,
                reason: hitlData.reason,
                riskLevel: hitlData.riskLevel,
                status: "pending",
                expiresAt: hitlData.expiresAt,
              });

              // Update tool call status in messages
              setMessages((prev) => {
                const lastAssistantIdx = findLastIndex(prev, (m: LangGraphMessage) => m.role === "assistant");
                if (lastAssistantIdx >= 0) {
                  const updated = [...prev];
                  const lastMsg = { ...updated[lastAssistantIdx] };
                  if (lastMsg.toolCalls) {
                    lastMsg.toolCalls = lastMsg.toolCalls.map((tc) =>
                      tc.toolName === hitlData.toolName
                        ? { ...tc, status: "awaiting-approval" as const }
                        : tc
                    );
                    updated[lastAssistantIdx] = lastMsg;
                    return updated;
                  }
                }
                return prev;
              });
              break;
            }

            case "hitl.resolved": {
              const resolvedData = payload as {
                approved: boolean;
                feedback?: string;
              };

              setHitlRequest((prev) =>
                prev
                  ? {
                      ...prev,
                      status: resolvedData.approved ? "approved" : "denied",
                    }
                  : null
              );

              // Clear HITL request after a short delay for UI feedback
              setTimeout(() => setHitlRequest(null), 1000);
              break;
            }

            case "run.completed":
              setStatus("ready");
              break;

            case "run.failed": {
              const failedData = payload as { error: string };
              setError(failedData.error);
              setStatus("error");
              break;
            }

            default:
              // Unknown event type - ignore
              break;
          }
        }
      } catch (err: unknown) {
        if (err instanceof Error && err.name === "AbortError") {
          // Request was aborted - not an error
          return;
        }
        const errorMessage = err instanceof Error ? err.message : "Unknown error";
        setError(errorMessage);
        setStatus("error");
      }
    },
    [userId]
  );

  /**
   * Approve a pending tool call.
   */
  const approveToolCall = useCallback(
    async (feedback?: string) => {
      if (!hitlRequest) return;

      const config = getConfig();
      const apiBase = config.apiUrl.endsWith("/")
        ? config.apiUrl.slice(0, -1)
        : config.apiUrl;

      try {
        const response = await fetch(`${apiBase}/langgraph/approve`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId: threadIdRef.current,
            approved: true,
            feedback,
          }),
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({ error: response.statusText }));
          throw new Error(errorData.error || `HTTP ${response.status}`);
        }

        setHitlRequest((prev) =>
          prev ? { ...prev, status: "approved" } : null
        );

        // Clear after animation
        setTimeout(() => setHitlRequest(null), 1000);
      } catch (err: unknown) {
        const errorMessage = err instanceof Error ? err.message : "Approval failed";
        setError(errorMessage);
      }
    },
    [hitlRequest]
  );

  /**
   * Deny a pending tool call.
   */
  const denyToolCall = useCallback(
    async (feedback?: string) => {
      if (!hitlRequest) return;

      const config = getConfig();
      const apiBase = config.apiUrl.endsWith("/")
        ? config.apiUrl.slice(0, -1)
        : config.apiUrl;

      try {
        const response = await fetch(`${apiBase}/langgraph/approve`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId: threadIdRef.current,
            approved: false,
            feedback,
          }),
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({ error: response.statusText }));
          throw new Error(errorData.error || `HTTP ${response.status}`);
        }

        setHitlRequest((prev) =>
          prev ? { ...prev, status: "denied" } : null
        );

        // Clear after animation
        setTimeout(() => setHitlRequest(null), 1000);
      } catch (err: unknown) {
        const errorMessage = err instanceof Error ? err.message : "Denial failed";
        setError(errorMessage);
      }
    },
    [hitlRequest]
  );

  /**
   * Clear the current error.
   */
  const clearError = useCallback(() => {
    setError(null);
    if (status === "error") {
      setStatus("ready");
    }
  }, [status]);

  /**
   * Start a new thread (clears messages and generates new thread ID).
   */
  const newThread = useCallback(() => {
    abortControllerRef.current?.abort();
    threadIdRef.current = generateId();
    setMessages([]);
    setStatus("ready");
    setHitlRequest(null);
    setError(null);
    setCurrentAgent(null);
  }, []);

  return {
    messages,
    status,
    hitlRequest,
    error,
    currentAgent,
    sendMessage,
    approveToolCall,
    denyToolCall,
    clearError,
    newThread,
  };
}
