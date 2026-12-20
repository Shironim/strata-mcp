import type { NextStepRecommendation } from './output-contract';

export interface PlanTaskInput {
  root?: string;
  intent: string;
  target?: {
    file?: string;
    symbol?: string;
    symbol_id?: string;
    member?: string;
  };
}

export interface PlanTaskOutput {
  verdict: 'clean';
  intentCategory: string;
  recommended_tools: NextStepRecommendation[];
  estimated_token_budget: number;
  warnings: string[];
  nextSteps: NextStepRecommendation[];
}

function extractCandidateQuery(rawIntent: string): string {
  const trimmed = rawIntent.trim();
  if (/^[A-Za-z_][A-Za-z0-9_.-]{1,60}$/.test(trimmed)) {
    return trimmed;
  }
  const codeToken = trimmed.match(/\b(?:use[A-Z][A-Za-z0-9_]*|[A-Z][A-Za-z0-9_]{2,})\b/);
  return codeToken ? codeToken[0] : '<component-or-symbol>';
}

export function buildTaskPlan(input: PlanTaskInput): PlanTaskOutput {
  const intent = input.intent.trim().toLowerCase();
  const root = input.root;
  const target = input.target ?? {};
  const hasFile = Boolean(target.file?.trim());
  const hasSymbol = Boolean(target.symbol?.trim() || target.symbol_id?.trim());

  const targetArg: Record<string, unknown> = {
    ...(target.symbol_id ? { symbol_id: target.symbol_id } : {}),
    ...(target.file ? { file: target.file } : {}),
    ...(target.symbol ? { symbol: target.symbol } : {}),
    ...(target.member ? { member: target.member } : {}),
  };

  const warnings: string[] = [];
  if (!hasFile && !hasSymbol && (intent.includes('impact') || intent.includes('refactor') || intent.includes('bug') || intent.includes('ubah'))) {
    warnings.push('No target file or symbol was provided; start with search_code or map_workspace to resolve exact symbol_id/filePath.');
  }

  let intentCategory = 'workspace_orientation';
  const steps: NextStepRecommendation[] = [];
  let estimatedTokens = 1200;

  if (/(refactor|impact|break|hapus|delete|rename|ubah|dampak)/.test(intent)) {
    intentCategory = 'change_impact_and_refactor';
    estimatedTokens = 2200;
    if (hasFile || hasSymbol) {
      steps.push({
        tool: 'get_change_impact',
        args: { ...(root ? { root } : {}), target: targetArg },
        rationale: 'Compute risk level, affected components/routes, dynamic omissions, and linked architectural decisions.',
      });
    } else if (/(audit|risk|risiko|hotspot|coupling)/.test(intent)) {
      steps.push({
        tool: 'map_workspace',
        args: { ...(root ? { root } : {}), view: 'health', categories: ['couplingHotspots'] },
        rationale: 'Identify high-fan-in components and coupling hotspots before checking impact.',
      });
      if (/(coverage|test|uji)/.test(intent)) {
        steps.push({
          tool: 'get_untested_components',
          args: { ...(root ? { root } : {}) },
          rationale: 'Identify untested or weakly tested UI components.',
        });
      }
      steps.push({
        tool: 'explain_component',
        args: { ...(root ? { root } : {}), path: '<target-component-path>' },
        rationale: 'Inspect contract, dependents, test coverage, and risk factors for a hotspot component.',
      });
    } else {
      steps.push({
        tool: 'search_code',
        args: { ...(root ? { root } : {}), query: extractCandidateQuery(input.intent), kind: 'symbol' },
        rationale: 'Locate the target component or symbol before computing impact.',
      });
    }
    if (hasFile) {
      steps.push({
        tool: 'inspect_file',
        args: { ...(root ? { root } : {}), path: target.file },
        rationale: 'Verify TypeChecker-resolved props/emits/slots contract before editing.',
      });
    }
  } else if (/(bug|trace|error|state|store|pinia|flow|caller)/.test(intent)) {
    intentCategory = 'bug_and_state_trace';
    estimatedTokens = 2000;
    if (!hasSymbol) {
      steps.push({
        tool: 'search_code',
        args: { ...(root ? { root } : {}), query: extractCandidateQuery(input.intent), kind: 'symbol' },
        rationale: 'Resolve the target symbol name (state_flow requires target.symbol).',
      });
    }
    steps.push({
      tool: 'query_graph',
      args: {
        ...(root ? { root } : {}),
        query: 'state_flow',
        target: hasSymbol
          ? targetArg
          : { ...(hasFile ? { file: target.file } : {}), symbol: '<resolved-symbol>' },
        summary_only: true,
      },
      rationale: 'Check readers/writers counts before pulling full graph items.',
    });
    steps.push({
      tool: 'query_decisions',
      args: { ...(root ? { root } : {}), ...(hasFile ? { file: target.file } : {}), ...(target.symbol ? { symbol: target.symbol } : {}) },
      rationale: 'Review prior architectural decisions or known caveats on this target.',
    });
  } else if (/(route|api|endpoint|http|navigation|page)/.test(intent)) {
    intentCategory = 'route_and_flow_mapping';
    estimatedTokens = 1400;
    steps.push({
      tool: 'map_workspace',
      args: { ...(root ? { root } : {}), view: 'routes' },
      rationale: 'List page, layout, and API route entrypoints.',
    });
    steps.push({
      tool: 'map_workspace',
      args: { ...(root ? { root } : {}), view: 'flows' },
      rationale: 'Inspect outbound HTTP calls and Inertia/Ziggy navigation boundaries.',
    });
  } else if (/(audit|unused|orphan|health|duplicat|adoption|usage)/.test(intent)) {
    intentCategory = 'health_and_adoption_audit';
    estimatedTokens = 1800;
    steps.push({
      tool: 'map_workspace',
      args: { ...(root ? { root } : {}), view: 'health' },
      rationale: 'Inspect unused components, coupling hotspots, circular deps, and hygiene signals.',
    });
    if (hasFile || hasSymbol) {
      steps.push({
        tool: 'query_graph',
        args: {
          ...(root ? { root } : {}),
          query: 'component_tree',
          direction: 'up',
          target: targetArg,
          summary_only: true,
        },
        rationale: 'Count upward component consumers without flooding tokens.',
      });
    }
  } else if (/(test|coverage|untested|spec)/.test(intent)) {
    intentCategory = 'test_coverage_audit';
    estimatedTokens = 900;
    steps.push({
      tool: 'get_untested_components',
      args: { ...(root ? { root } : {}), ...(hasFile ? { file: target.file } : {}) },
      rationale: 'Map components to test files and identify untested or weakly-tested components.',
    });
  } else if (/(explain|understand|contract|overview component|pelajari)/.test(intent) && hasFile) {
    intentCategory = 'component_explanation';
    estimatedTokens = 1000;
    steps.push({
      tool: 'explain_component',
      args: { ...(root ? { root } : {}), path: target.file },
      rationale: 'Retrieve contract, usage, routes, state, tests, and decisions in a single call.',
    });
  } else if (/(decision|why|alasan|history|remember)/.test(intent)) {
    intentCategory = 'decision_memory_lookup';
    estimatedTokens = 600;
    steps.push({
      tool: 'query_decisions',
      args: {
        ...(root ? { root } : {}),
        ...(target.symbol_id ? { symbol_id: target.symbol_id } : {}),
        ...(target.file ? { file: target.file } : {}),
        ...(target.symbol ? { symbol: target.symbol } : {}),
      },
      rationale: 'Retrieve recorded architectural decisions for this workspace/target.',
    });
  } else {
    estimatedTokens = 400;
    steps.push({
      tool: 'get_wake_up',
      args: { ...(root ? { root } : {}) },
      rationale: 'Get a compact ~300-token briefing of frameworks, top routes, and active decisions.',
    });
    steps.push({
      tool: 'map_workspace',
      args: { ...(root ? { root } : {}), view: 'routes' },
      rationale: 'Locate primary page and API entrypoints.',
    });
  }

  return {
    verdict: 'clean',
    intentCategory,
    recommended_tools: steps,
    estimated_token_budget: estimatedTokens,
    warnings,
    nextSteps: steps,
  };
}
