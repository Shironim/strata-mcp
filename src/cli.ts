#!/usr/bin/env bun
import './plugins';
import { resolve } from 'node:path';
import {
  defaultSemanticPool,
  defaultWarmDbPool,
} from './engine/v2';
import {
  inspectFileTool,
  mapWorkspaceTool,
  queryGraphTool,
  readSliceTool,
  searchCodeTool,
} from './tools';
import { handleStrataInit } from './cli/commands/init';
import { handleStrataSync } from './cli/commands/sync';
import { parseSafePositiveInt, parseStringList } from './engine/path-resolver';
import { STRATA_VERSION } from './version';
import { StrataTelemetry, formatSummaryAsText } from './engine/telemetry';
import { printRootHelp, printCommandHelp } from './cli/help';
import { parseStringFlag, parseArgs } from './cli/arguments';

export { printRootHelp } from './cli/help';
export { printCommandHelp } from './cli/help';
export { BOOLEAN_FLAGS } from './cli/arguments';
export { parseStringFlag } from './cli/arguments';

function printToolResponse(res: { isError?: boolean; content: Array<{ text?: string }> }): void {
  const text = res.content.map((c) => c.text ?? '').join('\n');
  if (res.isError) {
    console.error(text);
    process.exit(1);
  }
  console.log(text);
}

export async function main(argv: string[] = process.argv.slice(2)) {
  const { flags, positional } = parseArgs(argv);

  if (flags['daemon-worker'] || flags.daemonWorker) {
    const [{ runStrataDaemonServer }, { createMcpServer }, { AnalysisSupervisor }] = await Promise.all([
      import('./daemon/daemon-server'),
      import('./mcp'),
      import('./analysis-supervisor'),
    ]);
    await runStrataDaemonServer<typeof AnalysisSupervisor.prototype>({
      createSupervisor: (runtime) => new AnalysisSupervisor({ runtime, ownsRuntime: false }),
      createServer: createMcpServer,
    });
    return;
  }

  if (flags.version || flags.v) {
    console.log(STRATA_VERSION);
    return;
  }

  const command = positional[0];
  const isJson = Boolean(flags.json);

  if (!command || command === 'help' || (command && (flags.help || flags.h))) {
    if (command && command !== 'help') {
      printCommandHelp(command);
    } else {
      printRootHelp();
    }
    return;
  }

  if (command === 'serve') {
    const { startMcpServer } = await import('./mcp');
    await startMcpServer({
      noDaemon: Boolean(flags['no-daemon'] || flags.noDaemon),
      daemonWorker: Boolean(flags['daemon-worker'] || flags.daemonWorker),
    });
    return;
  }

  if (command === 'daemon') {
    const sub = positional[1] ?? 'status';
    const { getStrataDaemonStatus, stopStrataDaemon } = await import('./daemon/daemon-proxy');
    if (sub === 'status') {
      console.log(JSON.stringify(getStrataDaemonStatus(), null, 2));
    } else if (sub === 'stop') {
      console.log(JSON.stringify(stopStrataDaemon(), null, 2));
    } else {
      console.error(`Unknown daemon subcommand: "${sub}". Use "status" or "stop".`);
      process.exit(1);
    }
    return;
  }

  switch (command) {
      case 'init': {
        const targetDir = parseStringFlag(flags.path ?? flags.p ?? flags.root) ?? positional[1] ?? process.cwd();
        await handleStrataInit({
          cwd: resolve(targetDir),
          harness: parseStringFlag(flags.harness ?? flags.agent),
          yes: Boolean(flags.yes || flags.y),
          force: Boolean(flags.force || flags.f),
        });
        break;
      }

      case 'sync': {
        const targetDir = resolve(parseStringFlag(flags.path ?? flags.p ?? flags.root) ?? positional[1] ?? process.cwd());
        await handleStrataSync({
          cwd: targetDir,
          packageKey: parseStringFlag(flags.package),
          force: Boolean(flags.force || flags.f),
          json: isJson,
        });
        break;
      }

      case 'map': {
        const root = resolve(parseStringFlag(flags.path ?? flags.p ?? flags.root) ?? positional[1] ?? process.cwd());
        const categories = parseStringList(flags.categories);
        const excludeGlob = parseStringList(flags['exclude-glob']);
        const expectedRevision = parseStringFlag(flags['expected-revision']);
        const maxBytes = parseSafePositiveInt(flags['max-bytes']);
        const snapshot = parseStringFlag(flags.snapshot);
        const snapshotLabel = parseStringFlag(flags['snapshot-label']);
        const res = await mapWorkspaceTool.handler({
          workspace_path: root,
          view: parseStringFlag(flags.view) ?? 'overview',
          package: parseStringFlag(flags.package),
          path_prefix: parseStringFlag(flags.prefix),
          sort_by: parseStringFlag(flags['sort-by']),
          ...(excludeGlob?.length ? { exclude_glob: excludeGlob } : {}),
          ...(categories?.length ? { categories } : {}),
          ...(flags['force-sync'] || flags.forceSync ? { force_sync: true } : {}),
          ...(snapshot ? { snapshot } : {}),
          ...(snapshotLabel ? { snapshot_label: snapshotLabel } : {}),
          limit: parseSafePositiveInt(flags.limit),
          cursor: parseStringFlag(flags.cursor),
          ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
          ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
          format: isJson ? 'json' : 'text',
        });
        printToolResponse(res);
        break;
      }

      case 'inspect': {
        const filePath = positional[1];
        if (!filePath) {
          console.error('Error: Please provide a target file path. Example: strata inspect src/Button.vue');
          process.exit(1);
        }
        const root = resolve(parseStringFlag(flags.path ?? flags.p ?? flags.root) ?? process.cwd());
        const sections = parseStringList(flags.sections);
        const expectedRevision = parseStringFlag(flags['expected-revision']);
        const maxBytes = parseSafePositiveInt(flags['max-bytes']);
        const res = await inspectFileTool.handler({
          workspace_path: root,
          file_path: filePath,
          ...(sections?.length ? { sections } : {}),
          resolve_types: flags['types'] !== false && !flags['no-types'],
          ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
          ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
          format: isJson ? 'json' : 'text',
        });
        printToolResponse(res);
        break;
      }

      case 'graph': {
        const query = positional[1];
        if (!query) {
          console.error(
            'Error: Provide a graph query (definition | references | call_hierarchy | component_tree | state_flow | impact).'
          );
          process.exit(1);
        }
        const root = resolve(parseStringFlag(flags.path ?? flags.p ?? flags.root) ?? process.cwd());
        const file = parseStringFlag(flags.file) ?? positional[2];
        const packages = parseStringList(flags.package);
        const excludePaths = parseStringList(flags['exclude-paths']);
        const maxDepth = parseSafePositiveInt(flags.depth ?? flags['max-depth']);
        const line = parseSafePositiveInt(flags.line);
        const column = parseSafePositiveInt(flags.column);
        const internalOnly = Boolean(flags['internal-only'] || flags.internalOnly);
        const groupBy = parseStringFlag(flags['group-by']);
        const excludeGenerated = flags['exclude-generated'] === false ? false : undefined;
        const expectedRevision = parseStringFlag(flags['expected-revision']);
        const maxBytes = parseSafePositiveInt(flags['max-bytes']);
        const hasScope = Boolean(packages?.length || maxDepth || internalOnly || excludePaths?.length);
        const res = await queryGraphTool.handler({
          workspace_path: root,
          query,
          target: {
            ...(file ? { file_path: file } : {}),
            ...(parseStringFlag(flags.symbol) ? { symbol: parseStringFlag(flags.symbol) } : {}),
            ...(parseStringFlag(flags['symbol-id']) ? { symbol_id: parseStringFlag(flags['symbol-id']) } : {}),
            ...(parseStringFlag(flags.member) ? { member: parseStringFlag(flags.member) } : {}),
            ...(line !== undefined ? { line } : {}),
            ...(column !== undefined ? { column } : {}),
          },
          direction: parseStringFlag(flags.direction),
          ...(groupBy ? { group_by: groupBy } : {}),
          ...(excludeGenerated !== undefined ? { exclude_generated: excludeGenerated } : {}),
          ...(hasScope
            ? {
                scope: {
                  ...(packages?.length ? { packages } : {}),
                  ...(maxDepth ? { max_depth: maxDepth } : {}),
                  ...(internalOnly ? { internal_only: true } : {}),
                  ...(excludePaths?.length ? { exclude_paths: excludePaths } : {}),
                },
              }
            : {}),
          limit: parseSafePositiveInt(flags.limit),
          cursor: parseStringFlag(flags.cursor),
          ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
          ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
          format: isJson ? 'json' : 'text',
        });
        printToolResponse(res);
        break;
      }

      case 'read': {
        const root = resolve(parseStringFlag(flags.path ?? flags.p ?? flags.root) ?? process.cwd());
        const linesRaw = parseStringFlag(flags.lines);
        let lines: [number, number] | undefined;
        if (linesRaw) {
          const parts = linesRaw.split(/[:-]/).map((n) => Number.parseInt(n.trim(), 10));
          const [startLine, endLine] = parts;
          if (
            parts.length === 2 &&
            startLine !== undefined &&
            endLine !== undefined &&
            Number.isInteger(startLine) &&
            Number.isInteger(endLine)
          ) {
            lines = [startLine, endLine];
          }
        }
        const rawContextLines = parseStringFlag(flags['context-lines']);
        const parsedContextLines = rawContextLines !== undefined ? Number.parseInt(rawContextLines, 10) : undefined;
        const contextLines =
          parsedContextLines !== undefined && Number.isInteger(parsedContextLines) && parsedContextLines >= 0
            ? parsedContextLines
            : undefined;
        const expectedRevision = parseStringFlag(flags['expected-revision']);
        const maxBytes = parseSafePositiveInt(flags['max-bytes']);
        const res = await readSliceTool.handler({
          workspace_path: root,
          source_ref: parseStringFlag(flags.ref ?? flags['source-ref']),
          symbol_id: parseStringFlag(flags['symbol-id']),
          file_path: positional[1],
          symbol: parseStringFlag(flags.symbol),
          block: parseStringFlag(flags.block),
          ...(lines ? { lines } : {}),
          ...(contextLines !== undefined ? { context_lines: contextLines } : {}),
          max_lines: parseSafePositiveInt(flags['max-lines']),
          ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
          ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
          format: isJson ? 'json' : 'text',
        });
        printToolResponse(res);
        break;
      }

      case 'search': {
        const query = positional[1];
        if (!query) {
          console.error('Error: Please provide a search query. Example: strata search formatOrderTotal');
          process.exit(1);
        }
        const root = resolve(parseStringFlag(flags.path ?? flags.p ?? flags.root) ?? process.cwd());
        const symbolKinds = parseStringList(flags['symbol-kinds']);
        const expectedRevision = parseStringFlag(flags['expected-revision']);
        const maxBytes = parseSafePositiveInt(flags['max-bytes']);
        const res = await searchCodeTool.handler({
          workspace_path: root,
          query,
          kind: parseStringFlag(flags.kind) ?? 'symbol',
          ...(symbolKinds?.length ? { symbol_kinds: symbolKinds } : {}),
          package: parseStringFlag(flags.package),
          path_prefix: parseStringFlag(flags.prefix),
          ...(flags['case-sensitive'] || flags.caseSensitive ? { case_sensitive: true } : {}),
          ...(flags.regex ? { regex: true } : {}),
          ...(flags['aggregate-only'] || flags.aggregateOnly ? { aggregate_only: true } : {}),
          limit: parseSafePositiveInt(flags.limit),
          cursor: parseStringFlag(flags.cursor),
          ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
          ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
          format: isJson ? 'json' : 'text',
        });
        printToolResponse(res);
        break;
      }

      case 'stats':
      case 'telemetry': {
        const targetDir = resolve(parseStringFlag(flags.path ?? flags.p ?? flags.root) ?? positional[1] ?? process.cwd());
        const days = parseSafePositiveInt(flags.days) ?? 7;
        const summary = StrataTelemetry.getSummary(targetDir, { days });
        if (isJson) {
          console.log(JSON.stringify(summary, null, 2));
        } else {
          console.log(formatSummaryAsText(summary));
        }
        break;
      }

      case 'update': {
        const { handleStrataUpdate } = await import('./cli/commands/update');
        const result = await handleStrataUpdate({
          check: Boolean(flags.check),
          version: positional[1],
          json: isJson,
        });
        if (isJson) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(result.message);
        }
        break;
      }

      default:
        console.error(`Unknown command: "${command}". Run "strata --help" for usage.`);
        process.exit(1);
    }
}

if (import.meta.main) {
  main()
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    })
    .finally(() => {
      defaultSemanticPool.disposeAll();
      defaultWarmDbPool.closeAll();
    });
}
