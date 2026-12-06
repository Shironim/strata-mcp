export const STRATA_INSTRUCTIONS = `# Strata MCP — Static and Semantic Code Analysis
Static AST and TypeScript semantic analysis for Vue, Nuxt, Inertia (Vue/React/Svelte), React, Next.js, Svelte, and Astro across single-repo, monolith, fullstack, and monorepo workspaces. Read-only; never mutates source files.

## Recommended Workflow (Map -> Inspect -> Query Graph -> Read Slice)
1. **Map (\`map_workspace\`)**: Start with \`view: "overview"\`, \`"packages"\`, \`"routes"\`, \`"files"\`, \`"flows"\`, or \`"health"\` (with optional \`categories\`, \`package\`, \`path_prefix\`, \`exclude_glob\`, \`snapshot\`) without reading file bodies.
2. **Inspect (\`inspect_file\`)**: Inspect a file's symbol outline, TypeChecker-resolved (or JS runtime) props/slots contract, render boundary, \`template_outline\`, and outbound HTTP/Inertia boundaries (body-free).
3. **Query Graph (\`query_graph\`)**: Use \`definition\`, \`references\`, \`call_hierarchy\`, \`component_tree\` (\`ancestors\` vs \`children\` when \`direction: "both"\`), \`state_flow\`, or \`impact\` across files and packages. \`references\` and \`impact\` omit generated files (\`.nuxt/\`, \`.next/\`, \`dist/\`) by default (\`exclude_generated: true\`).
4. **Read Slice (\`read_slice\`)**: Read only the needed symbol or range using \`source_ref\` or \`symbol_id\` handles from previous calls. Never invent line numbers.
5. **Search (\`search_code\`)**: When the file or symbol is unknown, search via \`kind: "symbol"\`, \`"component_usage"\`, \`"prop_usage"\`, or \`"text"\`.

## Boundaries & Evidence Discipline
- **Workspace Scope & Freshness (\`root\`, \`expected_revision\`, \`force_sync\`)**: Pass explicit \`root\` whenever multiple workspaces are open or no MCP \`roots\` are provided. Pass \`expected_revision\` (from a prior envelope) to guard multi-step edits against \`STALE_REVISION\`, or \`force_sync: true\` after external bulk changes.
- **Grouped Summaries**: On large workspaces, inspect \`SUMMARY BY PACKAGE\` / \`HEALTH SUMMARY BY PACKAGE\` first and narrow with \`package\`, \`categories\`, \`scope.packages\`, or \`cursor\`.
- **Evidence Transparency**: Check \`VERIFICATION: tier=graph|semantic|syntax-fallback\` and manually verify every item listed under \`OMISSIONS\` (such as dynamic spreads \`v-bind\` / \`{...props}\`).
- **Default Format & Budget**: \`format: "text"\` is compact and token-efficient (default \`16384\` bytes, or \`32768\` for \`view="health"\`); pass \`format: "json"\` only when structured JSON is required.
- **Resources, UI & Prompts**: Interactive UI at \`ui://strata/explorer.html\`; workspace snapshots at \`strata://apps\`, \`strata://project/overview\`, \`strata://components/index\`, and \`strata://component/{name}\`; workflow playbooks at prompts \`open-apps\`, \`onboard-workspace\`, \`trace-bug\`, and \`safe-refactor\`.
`.trim();
