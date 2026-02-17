/**
 * LangGraphChat Component - Chat interface for LangGraph streaming.
 *
 * This component provides the same UI as the existing Chat component but
 * uses the useLangGraphStream hook for LangGraph SSE streaming instead
 * of @inngest/use-agent.
 *
 * ## Features
 * - Real-time SSE streaming from LangGraph
 * - HITL approval UI for dangerous tools
 * - Message history display
 * - Error display with dismissal
 * - Theme toggle support
 */

import { useState, useRef, useMemo, KeyboardEvent, FormEvent } from "react";
import { useLangGraphStream, type LangGraphMessage, type LangGraphHitlRequest, type StreamStatus } from "../hooks/useLangGraphStream";
import { ToolApproval } from "./ToolApproval";
import { LoadingSpinner } from "./LoadingSpinner";
import { WaitingForApprovalIndicator } from "./StatusMessage";
import { useTheme } from "@/App";

interface LangGraphChatProps {
  userId: string;
}

/**
 * Chat input component with textarea and send button.
 */
function ChatInput({
  onSend,
  disabled,
  placeholder = "Type a message... (Enter to send, Shift+Enter for new line)",
}: {
  onSend: (message: string) => void;
  disabled: boolean;
  placeholder?: string;
}) {
  const [input, setInput] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (input.trim() && !disabled) {
      onSend(input.trim());
      setInput("");
      // Reset textarea height
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Submit on Enter (without Shift)
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSubmit(e);
    }
  };

  const handleInput = () => {
    // Auto-resize textarea
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
      textareaRef.current.style.height = `${Math.min(
        textareaRef.current.scrollHeight,
        200
      )}px`;
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="border-t border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-4"
    >
      <div className="flex gap-2 items-end max-w-4xl mx-auto">
        <div className="flex flex-1 min-w-0">
          <textarea
            ref={textareaRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            onInput={handleInput}
            placeholder={placeholder}
            disabled={disabled}
            rows={1}
            className="w-full resize-none rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 px-4 py-3 focus:border-indigo-500 dark:focus:border-indigo-400 focus:ring-2 focus:ring-indigo-200 dark:focus:ring-indigo-800 focus:outline-none disabled:bg-gray-50 dark:disabled:bg-gray-800 disabled:text-gray-500 dark:disabled:text-gray-500"
          />
        </div>
        <button
          type="submit"
          disabled={disabled || !input.trim()}
          className="flex-shrink-0 bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-400 dark:disabled:bg-indigo-800 text-white rounded-xl w-12 h-12 transition-colors flex items-center justify-center"
        >
          {disabled ? (
            <LoadingSpinner size="md" />
          ) : (
            <svg
              className="w-5 h-5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"
              />
            </svg>
          )}
        </button>
      </div>
      <p className="text-xs text-gray-400 dark:text-gray-500 text-center mt-2">
        Press Enter to send, Shift+Enter for new line
      </p>
    </form>
  );
}

/**
 * Error banner component.
 */
function ErrorBanner({
  message,
  onDismiss,
}: {
  message: string;
  onDismiss: () => void;
}) {
  return (
    <div className="bg-red-50 dark:bg-red-900/30 border-b border-red-200 dark:border-red-800 px-4 py-3">
      <div className="max-w-4xl mx-auto flex items-center justify-between">
        <div className="flex items-center gap-2 text-red-700 dark:text-red-400">
          <svg
            className="w-5 h-5"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
            />
          </svg>
          <span className="text-sm">{message}</span>
        </div>
        <button
          onClick={onDismiss}
          className="text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300"
        >
          <svg
            className="w-5 h-5"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M6 18L18 6M6 6l12 12"
            />
          </svg>
        </button>
      </div>
    </div>
  );
}

/**
 * Get status indicator color based on stream status.
 */
function getStatusColor(status: StreamStatus): string {
  switch (status) {
    case "ready":
      return "bg-green-500";
    case "streaming":
      return "bg-yellow-500 animate-pulse";
    case "error":
      return "bg-red-500";
    default:
      return "bg-gray-400";
  }
}

/**
 * Get status text based on stream status.
 */
function getStatusText(status: StreamStatus): string {
  switch (status) {
    case "ready":
      return "Connected";
    case "streaming":
      return "Processing...";
    case "error":
      return "Error";
    default:
      return "Disconnected";
  }
}

/**
 * Theme toggle button component.
 */
function ThemeToggle() {
  const { theme, toggleTheme } = useTheme();

  return (
    <button
      onClick={toggleTheme}
      className="p-2 rounded-lg text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
      aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
    >
      {theme === "dark" ? (
        <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"
          />
        </svg>
      ) : (
        <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"
          />
        </svg>
      )}
    </button>
  );
}

/**
 * Chat header component.
 */
function ChatHeader({
  status,
  currentAgent,
  onNewThread,
}: {
  status: StreamStatus;
  currentAgent: string | null;
  onNewThread: () => void;
}) {
  return (
    <header className="bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 px-4 py-3">
      <div className="max-w-4xl mx-auto flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-indigo-600 rounded-xl flex items-center justify-center">
            <svg
              className="w-6 h-6 text-white"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
              />
            </svg>
          </div>
          <div>
            <h1 className="font-semibold text-gray-900 dark:text-gray-100">
              AgentOps
              <span className="ml-2 text-xs font-normal text-indigo-500 dark:text-indigo-400">
                LangGraph
              </span>
            </h1>
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1">
                <div className={`w-2 h-2 rounded-full ${getStatusColor(status)}`} />
                <span className="text-xs text-gray-400 dark:text-gray-500">
                  {getStatusText(status)}
                </span>
              </div>
              {currentAgent && (
                <span className="text-xs text-indigo-500 dark:text-indigo-400">
                  {currentAgent}
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <ThemeToggle />
          <button
            onClick={onNewThread}
            className="text-sm text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300 font-medium flex items-center gap-1"
          >
            <svg
              className="w-4 h-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 4v16m8-8H4"
              />
            </svg>
            New Chat
          </button>
        </div>
      </div>
    </header>
  );
}

/**
 * Render a text part with basic markdown support.
 */
function TextRenderer({ content }: { content: string }) {
  // Simple code block detection
  const parts = content.split(/(```[\s\S]*?```)/g);

  return (
    <>
      {parts.map((part, i) => {
        if (part.startsWith("```")) {
          // Extract language and code
          const match = part.match(/```(\w*)\n?([\s\S]*?)```/);
          if (match) {
            const [, language, code] = match;
            return (
              <div key={i} className="my-2">
                {language && (
                  <div className="bg-gray-800 text-gray-400 text-xs px-3 py-1 rounded-t-lg">
                    {language}
                  </div>
                )}
                <pre
                  className={`bg-gray-900 text-gray-100 p-3 overflow-x-auto font-mono text-sm ${
                    language ? "rounded-b-lg" : "rounded-lg"
                  }`}
                >
                  <code>{code.trim()}</code>
                </pre>
              </div>
            );
          }
        }

        // Handle inline code
        const inlineCodeParts = part.split(/(`[^`]+`)/g);
        return (
          <span key={i}>
            {inlineCodeParts.map((codePart, j) => {
              if (codePart.startsWith("`") && codePart.endsWith("`")) {
                return (
                  <code
                    key={j}
                    className="bg-gray-100 dark:bg-gray-700 text-gray-800 dark:text-gray-200 px-1.5 py-0.5 rounded text-sm font-mono"
                  >
                    {codePart.slice(1, -1)}
                  </code>
                );
              }
              // Preserve newlines
              return codePart.split("\n").map((line, k, arr) => (
                <span key={`${j}-${k}`}>
                  {line}
                  {k < arr.length - 1 && <br />}
                </span>
              ));
            })}
          </span>
        );
      })}
    </>
  );
}

/**
 * Render a tool call with its status.
 */
function ToolCallRenderer({
  toolCall,
}: {
  toolCall: {
    id: string;
    toolName: string;
    toolInput?: Record<string, unknown>;
    toolResult?: string;
    status: string;
  };
}) {
  // Map status to colors
  const statusColors: Record<string, string> = {
    pending:
      "bg-blue-50 dark:bg-blue-900/30 border-blue-200 dark:border-blue-800",
    executing:
      "bg-yellow-50 dark:bg-yellow-900/30 border-yellow-200 dark:border-yellow-800",
    "awaiting-approval":
      "bg-orange-50 dark:bg-orange-900/30 border-orange-200 dark:border-orange-800",
    completed:
      "bg-green-50 dark:bg-green-900/30 border-green-200 dark:border-green-800",
  };

  const colors = statusColors[toolCall.status] || statusColors.completed;
  const isComplete = toolCall.status === "completed";

  return (
    <div className={`${colors} border rounded-lg p-3 my-2 text-sm`}>
      <div className="flex items-center gap-2 mb-2">
        <svg
          className="w-4 h-4 text-gray-500 dark:text-gray-400"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
          />
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
          />
        </svg>
        <span className="font-mono font-medium text-gray-900 dark:text-gray-100">
          {toolCall.toolName}
        </span>
        {!isComplete && (
          <span
            className={`text-xs px-2 py-0.5 rounded ${
              toolCall.status === "executing"
                ? "bg-yellow-200 dark:bg-yellow-800 text-yellow-800 dark:text-yellow-200"
                : toolCall.status === "awaiting-approval"
                ? "bg-orange-200 dark:bg-orange-800 text-orange-800 dark:text-orange-200"
                : "bg-blue-200 dark:bg-blue-800 text-blue-800 dark:text-blue-200"
            }`}
          >
            {toolCall.status}
          </span>
        )}
      </div>
      {toolCall.toolInput && (
        <pre className="bg-gray-100 dark:bg-gray-800 text-gray-800 dark:text-gray-200 rounded p-2 overflow-x-auto text-xs font-mono">
          {JSON.stringify(toolCall.toolInput, null, 2)}
        </pre>
      )}
      {/* Show result if available */}
      {toolCall.status === "completed" && toolCall.toolResult !== undefined && (
        <div className="mt-2 bg-gray-900 dark:bg-gray-950 text-gray-100 rounded p-2 overflow-x-auto text-xs font-mono">
          {toolCall.toolResult}
        </div>
      )}
    </div>
  );
}

/**
 * Single message component.
 */
function MessageItem({ message }: { message: LangGraphMessage }) {
  const isUser = message.role === "user";

  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"} mb-4`}>
      <div
        className={`max-w-[80%] ${
          isUser
            ? "bg-indigo-600 text-white rounded-2xl rounded-br-md"
            : "bg-gray-100 dark:bg-gray-800 text-gray-900 dark:text-gray-100 rounded-2xl rounded-bl-md"
        } px-4 py-3`}
      >
        {/* Agent name badge */}
        {!isUser && message.agentName && (
          <div className="text-xs text-indigo-500 dark:text-indigo-400 mb-1 font-medium">
            {message.agentName}
          </div>
        )}

        {/* Message content */}
        {message.content && <TextRenderer content={message.content} />}

        {/* Tool calls */}
        {message.toolCalls && message.toolCalls.length > 0 && (
          <div className="mt-2">
            {message.toolCalls.map((tc) => (
              <ToolCallRenderer key={tc.id} toolCall={tc} />
            ))}
          </div>
        )}

        {/* Timestamp */}
        <div
          className={`text-xs mt-2 ${
            isUser ? "text-indigo-200" : "text-gray-400 dark:text-gray-500"
          }`}
        >
          {message.timestamp.toLocaleTimeString()}
        </div>
      </div>
    </div>
  );
}

/**
 * Typing indicator shown while agent is processing.
 */
function TypingIndicator() {
  return (
    <div className="flex justify-start mb-4">
      <div className="bg-gray-100 dark:bg-gray-800 rounded-2xl rounded-bl-md px-4 py-3">
        <div className="flex items-center gap-1">
          <span className="text-xs text-gray-500 dark:text-gray-400 mr-2">
            Agent thinking
          </span>
          <span className="typing-dot w-2 h-2 bg-gray-400 dark:bg-gray-500 rounded-full" />
          <span className="typing-dot w-2 h-2 bg-gray-400 dark:bg-gray-500 rounded-full" />
          <span className="typing-dot w-2 h-2 bg-gray-400 dark:bg-gray-500 rounded-full" />
        </div>
      </div>
    </div>
  );
}

/**
 * Message list component with HITL support.
 */
function LangGraphMessageList({
  messages,
  isStreaming,
  hitlRequest,
  onApprove,
  onDeny,
}: {
  messages: LangGraphMessage[];
  isStreaming: boolean;
  hitlRequest: LangGraphHitlRequest | null;
  onApprove: () => void;
  onDeny: (feedback?: string) => void;
}) {
  const bottomRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to bottom when messages change
  useMemo(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, isStreaming, hitlRequest]);

  if (messages.length === 0 && !isStreaming) {
    return (
      <div className="flex-1 flex items-center justify-center text-gray-400 dark:text-gray-500">
        <div className="text-center">
          <svg
            className="w-16 h-16 mx-auto mb-4 text-gray-300 dark:text-gray-600"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1}
              d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
            />
          </svg>
          <p className="text-lg font-medium">Start a conversation</p>
          <p className="text-sm">Send a message to begin interacting with the agent</p>
        </div>
      </div>
    );
  }

  const hasPendingApproval = hitlRequest?.status === "pending";

  return (
    <div className="flex-1 overflow-y-auto p-4 scrollbar-thin">
      {messages.map((message) => (
        <MessageItem key={message.id} message={message} />
      ))}

      {/* Show HITL approval UI if pending */}
      {hitlRequest && hitlRequest.status === "pending" && (
        <div className="mb-4">
          <ToolApproval
            tool={{
              id: hitlRequest.requestId,
              name: hitlRequest.toolName,
              args: hitlRequest.toolInput,
            }}
            reason={hitlRequest.reason}
            onApprove={onApprove}
            onDeny={(feedback) => onDeny(feedback)}
          />
        </div>
      )}

      {/* Show appropriate indicator based on state */}
      {isStreaming && !hasPendingApproval && <TypingIndicator />}
      {hasPendingApproval && <WaitingForApprovalIndicator />}
      <div ref={bottomRef} />
    </div>
  );
}

/**
 * Main LangGraph Chat component.
 */
export function LangGraphChat({ userId }: LangGraphChatProps) {
  const {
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
  } = useLangGraphStream(userId);

  const isStreaming = status === "streaming";
  const hasPendingApproval = hitlRequest?.status === "pending";

  return (
    <div className="flex flex-col h-screen bg-gray-50 dark:bg-gray-900">
      <ChatHeader
        status={status}
        currentAgent={currentAgent}
        onNewThread={newThread}
      />

      {error && <ErrorBanner message={error} onDismiss={clearError} />}

      <div className="flex-1 flex flex-col overflow-hidden max-w-4xl w-full mx-auto">
        <LangGraphMessageList
          messages={messages}
          isStreaming={isStreaming}
          hitlRequest={hitlRequest}
          onApprove={() => approveToolCall()}
          onDeny={(feedback) => denyToolCall(feedback)}
        />
      </div>

      <ChatInput
        onSend={sendMessage}
        disabled={isStreaming}
        placeholder={
          hasPendingApproval
            ? "Waiting for your approval above..."
            : "Type a message... (Enter to send, Shift+Enter for new line)"
        }
      />
    </div>
  );
}
