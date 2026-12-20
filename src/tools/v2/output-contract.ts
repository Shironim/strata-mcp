import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ToolCallResponse } from '../types';

export type StratifiedVerdict = 'clean' | 'affected' | 'blocked' | 'unknown' | 'error';

export interface NextStepRecommendation {
  tool: string;
  args: Record<string, unknown>;
  rationale: string;
}

export const STRATIFIED_OUTPUT_SCHEMA: NonNullable<Tool['outputSchema']> = {
  type: 'object',
  properties: {
    verdict: {
      type: 'string',
      enum: ['clean', 'affected', 'blocked', 'unknown', 'error'],
      description: 'Machine-readable outcome classification for agent routing.',
    },
    summary: {
      type: 'string',
      description: 'Concise single-line summary of the response.',
    },
    workspaceRevision: {
      type: 'string',
      description: 'Current workspace index revision token.',
    },
    data: {
      type: 'object',
      additionalProperties: true,
    },
    pagination: {
      type: 'object',
      properties: {
        total: { type: 'integer' },
        offset: { type: 'integer' },
        limit: { type: 'integer' },
        hasMore: { type: 'boolean' },
        nextCursor: { type: ['string', 'null'] },
      },
    },
    omissions: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
    },
    diagnostics: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
    },
    nextSteps: {
      type: 'array',
      items: {
        type: 'object',
        required: ['tool', 'args', 'rationale'],
        properties: {
          tool: { type: 'string' },
          args: { type: 'object', additionalProperties: true },
          rationale: { type: 'string' },
        },
      },
    },
    error: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
      },
    },
  },
};

function deriveVerdict(
  response: ToolCallResponse,
  sc: Record<string, unknown>
): StratifiedVerdict {
  if (response.isError || sc.error) {
    const errCode = (sc.error as { code?: string } | undefined)?.code;
    if (errCode === 'PATH_TRAVERSAL_DENIED' || errCode === 'WORKSPACE_ROOT_REQUIRED' || errCode === 'WORKSPACE_BOUNDARY_ERROR') {
      return 'blocked';
    }
    return 'error';
  }
  if (typeof sc.verdict === 'string') {
    return sc.verdict as StratifiedVerdict;
  }

  const omissions = Array.isArray(sc.omissions) ? sc.omissions : [];
  const diagnostics = Array.isArray(sc.diagnostics) ? sc.diagnostics : [];
  const hasBlockingDiag = diagnostics.some(
    (d) => d && typeof d === 'object' && (d as { severity?: string }).severity === 'error'
  );
  const verificationTier = (sc.verification as { tier?: string } | undefined)?.tier;
  const data = (sc.data && typeof sc.data === 'object' ? sc.data : {}) as Record<string, unknown>;
  const items = Array.isArray(data.items) ? data.items : Array.isArray(data.matches) ? data.matches : undefined;

  if (omissions.length > 0 || hasBlockingDiag) {
    return 'affected';
  }
  if (verificationTier === 'unknown' && (!items || items.length === 0)) {
    return 'unknown';
  }
  if (items && items.length > 0 && sc.queryKind === 'impact') {
    return 'affected';
  }
  return 'clean';
}

function deriveNextSteps(
  toolName: string,
  args: Record<string, unknown>,
  sc: Record<string, unknown>
): NextStepRecommendation[] {
  if (Array.isArray(sc.nextSteps)) {
    return sc.nextSteps as NextStepRecommendation[];
  }
  const steps: NextStepRecommendation[] = [];
  const root = typeof args.workspace_path === 'string' ? args.workspace_path : undefined;

  const pagination = sc.pagination as { hasMore?: boolean; nextCursor?: string } | undefined;
  if (pagination?.hasMore && pagination.nextCursor) {
    steps.push({
      tool: toolName,
      args: { ...args, cursor: pagination.nextCursor },
      rationale: 'Fetch the next page of results using the returned cursor.',
    });
  }

  const omissions = Array.isArray(sc.omissions) ? sc.omissions : [];
  if (omissions.length > 0) {
    const first = omissions[0] as { filePath?: string; line?: number } | undefined;
    if (first?.filePath) {
      steps.push({
        tool: 'read_slice',
        args: {
          ...(root ? { root } : {}),
          path: first.filePath,
          ...(typeof first.line === 'number' ? { lines: [Math.max(1, first.line - 5), first.line + 15] } : {}),
        },
        rationale: 'Inspect dynamic omission site manually before editing.',
      });
    }
  }

  if (toolName === 'map_workspace' && args.view === 'overview' && steps.length === 0) {
    steps.push({
      tool: 'map_workspace',
      args: { ...(root ? { root } : {}), view: 'health' },
      rationale: 'Check workspace architectural health signals and diagnostics.',
    });
  } else if (toolName === 'query_graph' && steps.length === 0) {
    const data = (sc.data && typeof sc.data === 'object' ? sc.data : {}) as Record<string, unknown>;
    const items = Array.isArray(data.items) ? data.items : [];
    const firstItem = items[0] as { filePath?: string; line?: number } | undefined;
    if (firstItem?.filePath) {
      steps.push({
        tool: 'read_slice',
        args: {
          ...(root ? { root } : {}),
          path: firstItem.filePath,
          ...(typeof firstItem.line === 'number' ? { lines: [Math.max(1, firstItem.line - 5), firstItem.line + 15] } : {}),
        },
        rationale: 'Read the exact source slice for the top graph match.',
      });
    }
  }

  return steps;
}

export function enrichStructuredResponse(
  toolName: string,
  args: Record<string, unknown>,
  response: ToolCallResponse
): ToolCallResponse {
  if (!response.structuredContent) {
    return response;
  }
  const sc = response.structuredContent;
  const verdict = deriveVerdict(response, sc);
  const nextSteps = deriveNextSteps(toolName, args, sc);

  return {
    ...response,
    structuredContent: {
      ...sc,
      verdict,
      nextSteps,
    },
  };
}
