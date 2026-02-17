/**
 * OpenTelemetry Callback Handler for LangChain/LangGraph.
 *
 * A BaseCallbackHandler subclass that hooks into LangChain's internal
 * callback system to capture real execution timing for operations inside
 * graph nodes:
 *
 * - LLM calls: model start/finish with token counts and model name
 * - Tool calls: tool start/finish with tool name and input/output size
 * - Chain/agent execution: ReAct agent loop start/finish
 *
 * These spans complement (not duplicate) auto-instrumented HTTP spans.
 * LLM spans add semantic context (model name, token counts) that generic
 * HTTP spans don't have. The LLM span is a parent wrapping the HTTP span.
 *
 * Span context is tracked per runId so child spans nest correctly.
 */

import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import {
  trace,
  context,
  SpanStatusCode,
  type Span,
  type Context,
  type Tracer,
} from "@opentelemetry/api";
import type { Serialized } from "@langchain/core/load/serializable";
import type { LLMResult } from "@langchain/core/outputs";

/**
 * Tracked span entry for correlating runId to active span and context.
 */
interface SpanEntry {
  span: Span;
  ctx: Context;
}

const tracer: Tracer = trace.getTracer("langgraph");

/**
 * Extract a readable name from a LangChain serialized object.
 *
 * For tools (DynamicStructuredTool), the actual tool name (e.g. "loki_query")
 * is in kwargs.name, not in the id array which just has the class name.
 */
function extractName(serialized: Serialized): string {
  // Check kwargs.name first - this has the instance name for tools
  const kwargs = (serialized as unknown as Record<string, unknown>).kwargs as
    | Record<string, unknown>
    | undefined;
  if (kwargs?.name && typeof kwargs.name === "string") {
    return kwargs.name;
  }
  if (serialized.name) {
    return serialized.name as string;
  }
  if (serialized.id && Array.isArray(serialized.id)) {
    return serialized.id[serialized.id.length - 1] || "unknown";
  }
  return "unknown";
}

/**
 * OTelCallbackHandler creates OpenTelemetry spans for LangChain operations.
 *
 * Pass an instance to graph.stream() via the `callbacks` config option:
 * ```typescript
 * const otelCallback = new OTelCallbackHandler(threadId, userId);
 * graph.stream(input, { ...config, callbacks: [otelCallback] });
 * ```
 */
export class OTelCallbackHandler extends BaseCallbackHandler {
  name = "OTelCallbackHandler";

  private spanMap = new Map<string, SpanEntry>();
  private threadId: string;
  private userId: string;

  constructor(threadId: string, userId: string) {
    super();
    this.threadId = threadId;
    this.userId = userId;
  }

  /**
   * Start a new span, nesting under a parent if parentRunId exists.
   */
  private startSpan(
    spanName: string,
    runId: string,
    parentRunId?: string,
    attributes?: Record<string, string | number | boolean>
  ): Span {
    const parentEntry = parentRunId
      ? this.spanMap.get(parentRunId)
      : undefined;
    const parentCtx = parentEntry?.ctx ?? context.active();

    const span = tracer.startSpan(
      spanName,
      {
        attributes: {
          "langgraph.run_id": runId,
          "langgraph.thread_id": this.threadId,
          "langgraph.user_id": this.userId,
          ...(parentRunId
            ? { "langgraph.parent_run_id": parentRunId }
            : {}),
          ...attributes,
        },
      },
      parentCtx
    );

    const ctx = trace.setSpan(parentCtx, span);
    this.spanMap.set(runId, { span, ctx });
    return span;
  }

  /**
   * End the span for a given runId with OK status.
   */
  private endSpan(
    runId: string,
    attributes?: Record<string, string | number | boolean>
  ): void {
    const entry = this.spanMap.get(runId);
    if (!entry) return;

    if (attributes) {
      entry.span.setAttributes(attributes);
    }
    entry.span.setStatus({ code: SpanStatusCode.OK });
    entry.span.end();
    this.spanMap.delete(runId);
  }

  /**
   * End the span for a given runId with ERROR status.
   */
  private endSpanWithError(runId: string, error: Error): void {
    const entry = this.spanMap.get(runId);
    if (!entry) return;

    entry.span.setStatus({
      code: SpanStatusCode.ERROR,
      message: error.message,
    });
    entry.span.recordException(error);
    entry.span.end();
    this.spanMap.delete(runId);
  }

  // -- Chain callbacks --

  async handleChainStart(
    chain: Serialized,
    _inputs: Record<string, unknown>,
    runId: string,
    _runType?: string,
    _tags?: string[],
    _metadata?: Record<string, unknown>,
    runName?: string,
    parentRunId?: string
  ): Promise<void> {
    const chainName = runName || extractName(chain);
    this.startSpan(`langgraph.chain.${chainName}`, runId, parentRunId, {
      "langgraph.chain.type": chainName,
    });
  }

  async handleChainEnd(
    _outputs: Record<string, unknown>,
    runId: string
  ): Promise<void> {
    this.endSpan(runId);
  }

  async handleChainError(error: Error, runId: string): Promise<void> {
    this.endSpanWithError(runId, error);
  }

  // -- LLM callbacks --

  async handleLLMStart(
    llm: Serialized,
    prompts: string[],
    runId: string,
    parentRunId?: string,
    _extraParams?: Record<string, unknown>,
    _tags?: string[],
    _metadata?: Record<string, unknown>,
    runName?: string
  ): Promise<void> {
    const modelName = runName || extractName(llm);
    const totalPromptLength = prompts.reduce((sum, p) => sum + p.length, 0);

    this.startSpan("langgraph.llm.invoke", runId, parentRunId, {
      "langgraph.llm.model": modelName,
      "langgraph.llm.prompt_count": prompts.length,
      "langgraph.llm.prompt_length": totalPromptLength,
    });
  }

  async handleLLMEnd(output: LLMResult, runId: string): Promise<void> {
    const attributes: Record<string, string | number | boolean> = {};

    // Extract token usage if available
    const tokenUsage = output.llmOutput?.tokenUsage;
    if (tokenUsage) {
      if (tokenUsage.promptTokens != null) {
        attributes["langgraph.llm.tokens.prompt"] = tokenUsage.promptTokens;
      }
      if (tokenUsage.completionTokens != null) {
        attributes["langgraph.llm.tokens.completion"] =
          tokenUsage.completionTokens;
      }
      if (tokenUsage.totalTokens != null) {
        attributes["langgraph.llm.tokens.total"] = tokenUsage.totalTokens;
      }
    }

    // Compute output length
    const outputText = output.generations
      .flat()
      .map((g) => g.text)
      .join("");
    attributes["langgraph.llm.output_length"] = outputText.length;

    this.endSpan(runId, attributes);
  }

  async handleLLMError(error: Error, runId: string): Promise<void> {
    this.endSpanWithError(runId, error);
  }

  // -- Tool callbacks --

  async handleToolStart(
    tool: Serialized,
    input: string,
    runId: string,
    parentRunId?: string,
    _tags?: string[],
    _metadata?: Record<string, unknown>,
    runName?: string
  ): Promise<void> {
    const toolName = runName || extractName(tool);
    this.startSpan(`langgraph.tool.${toolName}`, runId, parentRunId, {
      "langgraph.tool.name": toolName,
      "langgraph.tool.input_length": input.length,
    });
  }

  async handleToolEnd(output: string, runId: string): Promise<void> {
    this.endSpan(runId, {
      "langgraph.tool.output_length": output.length,
    });
  }

  async handleToolError(error: Error, runId: string): Promise<void> {
    this.endSpanWithError(runId, error);
  }

  // -- Cleanup --

  /**
   * End any orphaned spans. Safety net for error cases where
   * end callbacks were never fired.
   */
  flush(): void {
    for (const [runId, entry] of this.spanMap) {
      entry.span.setStatus({
        code: SpanStatusCode.ERROR,
        message: "Span orphaned - flush() called before end callback",
      });
      entry.span.end();
    }
    this.spanMap.clear();
  }
}
