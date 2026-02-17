/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly DEV: boolean;
  readonly PROD: boolean;
  readonly MODE: string;
  /**
   * Enable LangGraph streaming mode.
   * When 'true', uses direct SSE streaming instead of @inngest/use-agent.
   */
  readonly VITE_USE_LANGGRAPH?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
