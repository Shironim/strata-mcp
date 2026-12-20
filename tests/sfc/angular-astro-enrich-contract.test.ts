import { describe, expect, it } from 'bun:test';
import ts from 'typescript';
import { angularPlugin } from '../../src/plugins/angular';
import { astroPlugin } from '../../src/plugins/astro';

function createProgramForVirtual(fileName: string, code: string) {
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    strict: true,
    noEmit: true,
  };
  const defaultHost = ts.createCompilerHost(compilerOptions);
  const host: ts.CompilerHost = {
    ...defaultHost,
    fileExists: (f) => f === fileName || defaultHost.fileExists(f),
    readFile: (f) => (f === fileName ? code : defaultHost.readFile(f)),
    getSourceFile: (f, langVersion) =>
      f === fileName
        ? ts.createSourceFile(fileName, code, langVersion, true, ts.ScriptKind.TS)
        : defaultHost.getSourceFile(f, langVersion),
  };
  const program = ts.createProgram([fileName], compilerOptions, host);
  const sf = program.getSourceFile(fileName)!;
  return { checker: program.getTypeChecker(), sf };
}

describe('enrichContractWithTypes for Angular and Astro', () => {
  it('extracts Angular @Input, @Output, input(), output(), and model() contracts with types', () => {
    const code = `
      declare const Component: (meta: unknown) => ClassDecorator;
      declare const Input: (opts?: unknown) => PropertyDecorator;
      declare const Output: (alias?: string) => PropertyDecorator;
      declare class EventEmitter<T = unknown> {}
      declare function input<T>(initial?: T): T;
      declare namespace input { function required<T>(): T; }
      declare function output<T>(): { emit(v: T): void };
      declare function model<T>(initial?: T): T;

      @Component({ selector: 'app-user-card', template: '<div />' })
      export class UserCardComponent {
        @Input() title: string = '';
        @Input({ required: true }) count!: number;
        @Output() saved = new EventEmitter<string>();
        label = input<string>('default');
        id = input.required<number>();
        removed = output<number>();
        checked = model<boolean>(false);
      }
    `;
    const fileName = 'user-card.component.ts';
    const doc = angularPlugin.projectToVirtualTs(fileName, code, 'hash-ang');
    const baseFacts = angularPlugin.extractTier1Facts(doc, code);
    const { checker, sf } = createProgramForVirtual(fileName, doc.virtualCode);

    const enriched = angularPlugin.enrichContractWithTypes!(doc, checker, sf, baseFacts);
    expect(enriched.props.map((p) => ({ name: p.name, type: p.type, required: p.required }))).toEqual([
      { name: 'title', type: 'string', required: false },
      { name: 'count', type: 'number', required: true },
      { name: 'label', type: 'string', required: false },
      { name: 'id', type: 'number', required: true },
      { name: 'checked', type: 'false | true', required: false },
    ]);
    expect(enriched.emits).toEqual([
      { name: 'saved', payloadType: 'string' },
      { name: 'removed', payloadType: 'number' },
      { name: 'checkedChange', payloadType: 'false | true' },
    ]);
    expect(enriched.models).toEqual(['checked']);
  });

  it('extracts Astro interface Props and type Props from frontmatter', () => {
    const astroSource = `---
export interface Props {
  title: string;
  count?: number;
  variant?: 'primary' | 'secondary';
}
const { title, count = 0, variant = 'primary' } = Astro.props;
---
<div class={variant}>{title} ({count})</div>
`;
    const fileName = 'Card.astro';
    const doc = astroPlugin.projectToVirtualTs(fileName, astroSource, 'hash-astro');
    const baseFacts = astroPlugin.extractTier1Facts(doc, astroSource);
    const { checker, sf } = createProgramForVirtual('Card.astro.ts', doc.virtualCode);

    const enriched = astroPlugin.enrichContractWithTypes!(doc, checker, sf, baseFacts);
    expect(enriched.props.map((p) => ({ name: p.name, required: p.required }))).toEqual([
      { name: 'title', required: true },
      { name: 'count', required: false },
      { name: 'variant', required: false },
    ]);
    expect(enriched.props.find((p) => p.name === 'title')?.type).toBe('string');
    expect(enriched.props.find((p) => p.name === 'variant')?.type).toContain('"primary"');
  });
});
