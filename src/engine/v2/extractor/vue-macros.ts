import ts from 'typescript';

export interface VueMacroSummary {
  emits: string[];
  models: Array<{ name: string; type?: string; required: boolean }>;
}

/**
 * Extracts Vue 3 `defineEmits` and `defineModel` macro declarations from a virtual TSX SourceFile.
 */
export function extractVueMacros(sf: ts.SourceFile): VueMacroSummary {
  const emitsSet = new Set<string>();
  const modelsList: Array<{ name: string; type?: string; required: boolean }> = [];

  const collectVueMacros = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const macro = node.expression.text;
      if (macro === 'defineEmits') {
        const arg0 = node.arguments[0];
        if (arg0 && ts.isArrayLiteralExpression(arg0)) {
          for (const el of arg0.elements) {
            if (ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el)) {
              emitsSet.add(el.text);
            }
          }
        } else if (arg0 && ts.isObjectLiteralExpression(arg0)) {
          for (const prop of arg0.properties) {
            if (prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
              emitsSet.add(prop.name.text);
            }
          }
        }
        const extractEmitsFromMembers = (members: ts.NodeArray<ts.TypeElement>) => {
          for (const member of members) {
            if (ts.isCallSignatureDeclaration(member)) {
              const firstParam = member.parameters[0];
              if (
                firstParam?.type &&
                ts.isLiteralTypeNode(firstParam.type) &&
                ts.isStringLiteral(firstParam.type.literal)
              ) {
                emitsSet.add(firstParam.type.literal.text);
              }
            } else if (
              ts.isPropertySignature(member) &&
              member.name &&
              (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
            ) {
              emitsSet.add(member.name.text);
            }
          }
        };

        const typeArg = node.typeArguments?.[0];
        if (typeArg && ts.isTypeLiteralNode(typeArg)) {
          extractEmitsFromMembers(typeArg.members);
        } else if (typeArg && ts.isTypeReferenceNode(typeArg) && ts.isIdentifier(typeArg.typeName)) {
          const targetTypeName = typeArg.typeName.text;
          for (const stmt of sf.statements) {
            if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === targetTypeName) {
              extractEmitsFromMembers(stmt.members);
            } else if (
              ts.isTypeAliasDeclaration(stmt) &&
              stmt.name.text === targetTypeName &&
              ts.isTypeLiteralNode(stmt.type)
            ) {
              extractEmitsFromMembers(stmt.type.members);
            }
          }
        }
      } else if (macro === 'defineModel') {
        const arg0 = node.arguments[0];
        const arg1 = node.arguments[1];
        let modelName = 'modelValue';
        let optionsObj: ts.ObjectLiteralExpression | undefined;
        if (arg0 && (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0))) {
          modelName = arg0.text;
          if (arg1 && ts.isObjectLiteralExpression(arg1)) optionsObj = arg1;
        } else if (arg0 && ts.isObjectLiteralExpression(arg0)) {
          optionsObj = arg0;
        }
        let required = false;
        if (optionsObj) {
          for (const prop of optionsObj.properties) {
            if (
              ts.isPropertyAssignment(prop) &&
              ts.isIdentifier(prop.name) &&
              prop.name.text === 'required' &&
              prop.initializer.kind === ts.SyntaxKind.TrueKeyword
            ) {
              required = true;
            }
          }
        }
        const typeText = node.typeArguments?.[0]?.getText(sf);
        modelsList.push({
          name: modelName,
          ...(typeText ? { type: typeText } : {}),
          required,
        });
      }
    }
    ts.forEachChild(node, collectVueMacros);
  };
  collectVueMacros(sf);

  return { emits: [...emitsSet], models: modelsList };
}
