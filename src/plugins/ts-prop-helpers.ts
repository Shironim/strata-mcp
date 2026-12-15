import ts from 'typescript';
import type { EnrichedPropInfo } from './types';

export function formatReadableType(
  checker: ts.TypeChecker,
  sf: ts.SourceFile,
  type: ts.Type
): string {
  if (type.isUnion() && type.types.length <= 12) {
    const allLiteralOrPrimitive = type.types.every(
      (t) =>
        (t.flags &
          (ts.TypeFlags.StringLiteral |
            ts.TypeFlags.NumberLiteral |
            ts.TypeFlags.BooleanLiteral |
            ts.TypeFlags.Undefined |
            ts.TypeFlags.Null)) !==
        0
    );
    if (allLiteralOrPrimitive) {
      return type.types
        .map((t) => checker.typeToString(t, sf, ts.TypeFormatFlags.NoTruncation))
        .join(' | ');
    }
  }
  return checker
    .typeToString(
      type,
      sf,
      ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope
    )
    .replace(/import\([^)]+\)\./g, '');
}

function dedupeTopLevelUnion(typeStrings: Set<string>): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const raw of typeStrings) {
    let depth = 0;
    let start = 0;
    const pushPart = (seg: string) => {
      const trimmed = seg.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        parts.push(trimmed);
      }
    };
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === '(' || ch === '<' || ch === '{' || ch === '[') depth++;
      else if (ch === ')' || ch === '>' || ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
      else if (ch === '|' && depth === 0) {
        pushPart(raw.slice(start, i));
        start = i + 1;
      }
    }
    pushPart(raw.slice(start));
  }
  return parts.join(' | ');
}

export function extractPropsFromType(
  checker: ts.TypeChecker,
  sf: ts.SourceFile,
  type: ts.Type
): EnrichedPropInfo[] {
  if (type.isUnion()) {
    const nonNullishMembers = type.types.filter(
      (t) => (t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Never)) === 0
    );
    const hasNullish = nonNullishMembers.length < type.types.length;
    if (nonNullishMembers.length >= 2) {
      const merged = new Map<
        string,
        { types: Set<string>; seenCount: number; requiredInAll: boolean }
      >();
      for (const member of nonNullishMembers) {
        const seenInMember = new Set<string>();
        for (const sym of checker.getPropertiesOfType(member)) {
          const name = sym.getName();
          if (seenInMember.has(name)) continue;
          seenInMember.add(name);
          const propType = checker.getTypeOfSymbolAtLocation(sym, sf);
          const isOptional = (sym.flags & ts.SymbolFlags.Optional) !== 0;
          const typeStr = formatReadableType(checker, sf, propType);
          let entry = merged.get(name);
          if (!entry) {
            entry = { types: new Set<string>(), seenCount: 0, requiredInAll: true };
            merged.set(name, entry);
          }
          entry.types.add(typeStr);
          entry.seenCount += 1;
          if (isOptional) entry.requiredInAll = false;
        }
      }
      if (merged.size > 0) {
        const props: EnrichedPropInfo[] = [];
        for (const [name, entry] of merged) {
          props.push({
            name,
            type: dedupeTopLevelUnion(entry.types),
            required:
              !hasNullish &&
              entry.seenCount === nonNullishMembers.length &&
              entry.requiredInAll,
          });
        }
        return props;
      }
    }
  }

  const props: EnrichedPropInfo[] = [];
  for (const sym of checker.getPropertiesOfType(type)) {
    const propType = checker.getTypeOfSymbolAtLocation(sym, sf);
    const isOptional = (sym.flags & ts.SymbolFlags.Optional) !== 0;
    props.push({
      name: sym.getName(),
      type: formatReadableType(checker, sf, propType),
      required: !isOptional,
    });
  }
  return props;
}
