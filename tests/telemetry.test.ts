import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StrataTelemetry, type StrataToolCallEvent } from '../src/engine/telemetry';
import { createMcpServer } from '../src/mcp';
import { clearLastKnownProjectRoot } from '../src/engine/path-resolver';

let root: string;
let originalPreview: string | undefined;
const event: StrataToolCallEvent = {
  event: 'tool_call_completed', tool: 'find_code', action: 'search',
  duration_ms: 1, status: 'success', input: { code: 'private source', pattern: 'secret' },
};
const entries = () => readFileSync(StrataTelemetry.getLogPath(root), 'utf8').trim().split('\n').map(line => JSON.parse(line));

beforeEach(() => {
  root = mkdtempSync('/tmp/strata-tool-log-');
  mkdirSync(join(root, '.strata'));
  originalPreview = process.env.STRATA_LOG_PREVIEW;
  delete process.env.STRATA_LOG_PREVIEW;
});
afterEach(() => {
  if (originalPreview === undefined) delete process.env.STRATA_LOG_PREVIEW;
  else process.env.STRATA_LOG_PREVIEW = originalPreview;
  clearLastKnownProjectRoot();
  rmSync(root, { recursive: true, force: true });
});

test('writes JSONL metrics for the final UTF-8 response without retaining source or changing output', () => {
  const response = { content: [{ type: 'text', text: 'é🙂\nsecond' }, { type: 'text', text: 'third' }] };
  const before = JSON.stringify(response);
  StrataTelemetry.recordToolResponse(event, response, root);
  StrataTelemetry.recordToolResponse(event, { content: [] }, root);
  const [entry, empty] = entries();
  const bytes = Buffer.byteLength('é🙂\nsecondthird');
  expect(entry.metrics).toEqual({ bytes_out: bytes, lines_out: 3, estimated_tokens: Math.round(bytes / 4), response_bytes: Buffer.byteLength(before) });
  expect(entry.action).toBe('search');
  expect(entry.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(entry.input.code).toEqual({ bytes: 14 });
  expect(entry.output_digest).toEqual({ summary: 'preview_disabled' });
  expect(empty.output_digest.summary).toBe('empty_output');
  expect(JSON.stringify(response)).toBe(before);
  expect(readFileSync(StrataTelemetry.getLogPath(root), 'utf8')).not.toContain('private source');
});

test('detects bloat at the threshold including structuredContent and warns only on stderr', () => {
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  const stdout = spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    const base = { content: [{ text: '' }], structuredContent: { value: '' } };
    const padding = StrataTelemetry.BLOAT_BYTE_THRESHOLD - Buffer.byteLength(JSON.stringify(base));
    for (const size of [padding - 1, padding]) {
      StrataTelemetry.recordToolResponse(event, { ...base, structuredContent: { value: 'x'.repeat(size) } } as typeof base, root);
    }
    expect(entries().map(entry => entry.bloat_alert)).toEqual([false, true]);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(String(stderr.mock.calls[0][0])).toContain('BLOAT_WARN');
    expect(stdout).not.toHaveBeenCalled();
  } finally { stderr.mockRestore(); stdout.mockRestore(); }
});

test('digest normalizes whitespace and caps head/omission/tail to 300 characters', () => {
  expect(StrataTelemetry.createOutputDigest(' \n\t ')).toEqual({ summary: 'empty_output' });
  expect(StrataTelemetry.createOutputDigest(' hello\n world ')).toEqual({ sample_preview: 'hello world' });
  const text = 'HEAD' + 'x'.repeat(2000) + 'TAIL';
  const preview = StrataTelemetry.createOutputDigest(text).sample_preview!;
  expect(preview.length).toBeLessThanOrEqual(300);
  expect(preview.startsWith('HEAD')).toBe(true);
  expect(preview.endsWith('TAIL')).toBe(true);
  expect(preview).toContain('chars omitted');
  expect(StrataTelemetry.createOutputDigest(text, 5).sample_preview!.length).toBeLessThanOrEqual(5);
});

test('output preview requires explicit environment opt-in', () => {
  process.env.STRATA_LOG_PREVIEW = '1';
  StrataTelemetry.recordToolResponse(event, { content: [{ text: 'head\n' + 'x'.repeat(2000) + 'tail' }] }, root);
  expect(entries()[0].output_digest.sample_preview.length).toBeLessThanOrEqual(300);
});

test('rotates before a write would exceed 2 MiB and replaces the previous backup', () => {
  const path = StrataTelemetry.getLogPath(root);
  writeFileSync(path, 'x'.repeat(StrataTelemetry.MAX_LOG_SIZE_BYTES - 1));
  writeFileSync(path + '.1', 'old backup');
  StrataTelemetry.recordToolResponse(event, { content: [{ text: 'ok' }] }, root);
  expect(statSync(path + '.1').size).toBe(StrataTelemetry.MAX_LOG_SIZE_BYTES - 1);
  expect(entries()).toHaveLength(1);
  expect(statSync(path).size).toBeLessThanOrEqual(4096);
});

test('stderr failure still persists error diagnostics; file failure never escapes', () => {
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => { throw new Error('broken pipe'); });
  try {
    const failure: StrataToolCallEvent = { ...event, event: 'tool_call_failed', status: 'error', error: { code: 'TEST_ERROR', message: 'diagnosis', stack: 'private stack' } };
    expect(() => StrataTelemetry.recordToolResponse(failure, { content: [{ text: 'error' }] }, root)).not.toThrow();
    expect(entries()[0].error).toEqual({ code: 'TEST_ERROR', message: 'diagnosis' });
    rmSync(StrataTelemetry.getLogPath(root));
    mkdirSync(StrataTelemetry.getLogPath(root));
    expect(() => StrataTelemetry.recordToolResponse(failure, { content: [] }, root)).not.toThrow();
    const circular: any = {}; circular.self = circular;
    expect(() => StrataTelemetry.recordToolResponse(event, circular, root)).not.toThrow();
  } finally { stderr.mockRestore(); }
});

test('dispatcher records each of the six tools and unknown/worker failures once, with final result metrics', async () => {
  writeFileSync(join(root, 'package.json'), '{"dependencies":{"vue":"3"}}');
  const path = join(root, 'App.vue');
  writeFileSync(path, '<template><div /></template>');
  const server = createMcpServer();
  const calls = [
    ['map_workspace', { view: 'overview' }],
    ['inspect_file', { file_path: path }],
    ['query_graph', { query: 'component_tree', target: { file_path: path }, direction: 'up' }],
    ['read_slice', { file_path: path, lines: [1, 1] }],
    ['search_code', { query: 'App', kind: 'symbol' }],
    ['search_code', { query: '   ' }],
    ['unknown_tool', {}],
    ['search_code', { query: 'x'.repeat(2 * 1024 * 1024 + 1) }],
  ] as const;
  try {
    const handler = (server as any)._requestHandlers.get('tools/call');
    for (const [name, args] of calls) {
      const response = await handler({ method: 'tools/call', params: { name, arguments: { workspace_path: root, ...args, trace_id: 'test-trace' } } });
      const logs = entries();
      const entry = logs[logs.length - 1];
      expect(entry.tool).toBe(name);
      expect(entry.trace_id).toBe('test-trace');
      expect(entry.metrics.response_bytes).toBe(Buffer.byteLength(JSON.stringify(response)));
      expect(entry.status).toBe(response.isError ? 'error' : 'success');
      expect(response.metrics).toBeUndefined();
    }
    const allEntries = entries();
    const terminalEntries = allEntries.filter(e => e.event !== 'tool_call_started');
    const startedEntries = allEntries.filter(e => e.event === 'tool_call_started');
    expect(startedEntries).toHaveLength(calls.length - 1);
    expect(terminalEntries).toHaveLength(calls.length);
    expect(terminalEntries.slice(0, 5).map(entry => entry.status)).toEqual(['success', 'success', 'success', 'success', 'success']);
    expect(terminalEntries.at(-3).error.code).toBe('VALIDATION_ERROR');
    expect(terminalEntries.at(-2).error.code).toBe('UNKNOWN_TOOL');
    expect(terminalEntries.at(-1).error.message).toContain('REQUEST_TOO_LARGE');
  } finally { await server.close(); }
}, 30000);

test('preserves allowlisted non-sensitive inputs, stage, and sanitized stack_frames while redacting code/pattern', () => {
  const err = new Error('boom');
  err.stack = `Error: boom\n    at executeAstGrep (${join(root, 'src/engine/astgrep.ts')}:300:11)\n    at handler (${join(root, 'src/tools/find-code.ts')}:193:5)`;
  StrataTelemetry.recordToolResponse({
    event: 'tool_call_failed',
    tool: 'find_code',
    action: 'search',
    stage: 'ast-grep',
    duration_ms: 12,
    status: 'error',
    input: {
      path: join(root, 'src/App.vue'),
      mode: 'ast',
      code: 'secret source',
      pattern: 'secretPattern($$$)',
    },
    error: { code: 'EXECUTION_ERROR', message: 'boom', stack: err.stack },
  }, { content: [{ text: 'error' }] }, root);

  const [entry] = entries();
  expect(entry.stage).toBe('ast-grep');
  expect(entry.input.path).toBe('src/App.vue');
  expect(entry.input.mode).toBe('ast');
  expect(entry.input.code).toEqual({ bytes: 13 });
  expect(entry.input.pattern).toEqual({ bytes: 18 });
  expect(entry.stack_frames).toEqual([
    'at executeAstGrep (src/engine/astgrep.ts:300:11)',
    'at handler (src/tools/find-code.ts:193:5)',
  ]);
});

test('computes contextSavingsPercent when source_bytes is recorded', () => {
  StrataTelemetry.recordToolResponse(
    {
      event: 'tool_call_completed',
      tool: 'read_slice',
      duration_ms: 5,
      status: 'success',
      input: { path: 'src/App.vue' },
      metrics: { source_bytes: 2000, items_found: 1 },
    },
    { content: [{ type: 'text', text: 'x'.repeat(200) }] },
    root
  );
  const summary = StrataTelemetry.getSummary(root);
  expect(summary.totalSourceBytes).toBe(2000);
  expect(summary.contextSavingsPercent).toBe(90);
});

test('persists sanitized scalar domain fields such as verification_tier and drops nested values', () => {
  StrataTelemetry.recordToolResponse(
    {
      event: 'tool_call_completed',
      tool: 'map_workspace',
      duration_ms: 8,
      status: 'success',
      input: { view: 'health' },
      domain: {
        verification_tier: 'graph',
        ok: true,
        count: 3,
        nested: { secret: 'must-be-dropped' },
        long_value: 'v'.repeat(128),
      },
    },
    { content: [{ type: 'text', text: 'VERIFICATION: tier=graph' }] },
    root
  );

  const [entry] = entries();
  expect(entry.domain).toEqual({
    verification_tier: 'graph',
    ok: true,
    count: 3,
    long_value: 'v'.repeat(64),
  });
  expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThanOrEqual(4095);
});

test('dispatcher records domain.verification_tier for format=json responses where verification is a string', async () => {
  writeFileSync(join(root, 'package.json'), '{"dependencies":{"vue":"3"}}');
  writeFileSync(join(root, 'App.vue'), '<template><div /></template>');
  const server = createMcpServer();
  try {
    const handler = (server as any)._requestHandlers.get('tools/call');
    await handler({
      method: 'tools/call',
      params: { name: 'map_workspace', arguments: { workspace_path: root, view: 'flows', format: 'json', trace_id: 'json-tier-trace' } },
    });
    const entry = entries().at(-1);
    expect(entry.trace_id).toBe('json-tier-trace');
    expect(entry.domain?.verification_tier).toBe('graph');
  } finally {
    await server.close();
  }
}, 30000);
