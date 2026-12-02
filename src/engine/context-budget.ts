import type { ToolCallResponse } from '../tools/types';

export const MINIMUM_RESPONSE_BUDGET_BYTES = 512;
export const DEFAULT_RESPONSE_BUDGET_BYTES = 16 * 1024;

/** UTF-8 JSON ToolCallResponse bytes, including duplicated content/structuredContent. */
export function measureResponseBytes(result: ToolCallResponse): number {
  return Buffer.byteLength(JSON.stringify(result), 'utf8');
}

/** Small, actionable rejection when mandatory evidence or one atomic item cannot fit. */
function budgetRejection(
  code: string,
  maxBytes: number,
  requiredBytes: number,
  original?: ToolCallResponse
): ToolCallResponse {
  const originalCode = original?.isError
    ? original.content[0]?.text.match(/\b[A-Z][A-Z_]+(?=:)/)?.[0]?.slice(0, 48)
    : undefined;
  const retryMaxBytes = Math.min(Number.MAX_SAFE_INTEGER, requiredBytes + 128);
  const result: ToolCallResponse = {
    isError: true,
    content: [
      {
        type: 'text',
        text: `${code}: increase max_bytes (e.g. max_bytes=${retryMaxBytes}) or narrow scope; no complete analysis payload fits.${originalCode ? ` Original: ${originalCode}.` : ''}`,
      },
    ],
    structuredContent: {
      decision: {
        status: (original?.structuredContent?.retrieval as any)?.freshness === 'stale' ? 'stale' : 'unknown',
        emptyOutcome: 'analysis-failed',
        next: [{ action: 'increase-budget-or-narrow-scope', arg: 'max_bytes', value: retryMaxBytes }],
      },
      budget: { maxBytes, requiredBytes, retryMaxBytes, retryArg: 'max_bytes', responseBytes: 0 },
    },
  };
  const budget = result.structuredContent!.budget as { responseBytes: number };
  for (let i = 0; i < 8; i++) {
    const bytes = measureResponseBytes(result);
    if (budget.responseBytes === bytes) break;
    budget.responseBytes = bytes;
  }
  return result;
}

/** Final guard for transport failures that bypass the analysis handler. Excludes JSON-RPC framing. */
export function enforceResponseLimit(
  result: ToolCallResponse,
  maxBytes: unknown = DEFAULT_RESPONSE_BUDGET_BYTES
): ToolCallResponse {
  if (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes < MINIMUM_RESPONSE_BUDGET_BYTES) {
    return result;
  }
  const bytes = measureResponseBytes(result);
  return bytes <= maxBytes ? result : budgetRejection('BUDGET_RESPONSE_TOO_LARGE', maxBytes, bytes, result);
}
