export type StrataToolName =
  | 'map_workspace'
  | 'inspect_file'
  | 'query_graph'
  | 'read_slice'
  | 'search_code'
  | 'plan_task'
  | 'get_change_impact'
  | 'remember_decision'
  | 'query_decisions'
  | 'explain_component'
  | 'get_wake_up'
  | 'get_untested_components';

export const IDEMPOTENT_TOOL_NAMES: ReadonlySet<string> = new Set<StrataToolName>([
  'map_workspace',
  'inspect_file',
  'query_graph',
  'read_slice',
  'search_code',
  'plan_task',
  'get_change_impact',
  'query_decisions',
  'explain_component',
  'get_wake_up',
  'get_untested_components',
]);
