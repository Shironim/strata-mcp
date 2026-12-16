import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export interface ToolTelemetryHint {
  itemsFound?: number;
  sourceBytes?: number;
  sourcePath?: string;
}

export interface ToolCallResponse {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  telemetry?: ToolTelemetryHint;
  [key: string]: unknown;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Tool['inputSchema'];
  outputSchema?: Tool['outputSchema'];
  annotations?: Tool['annotations'];
  _meta?: Record<string, unknown>;
  handler: (args: Record<string, any>) => Promise<ToolCallResponse>;
}

