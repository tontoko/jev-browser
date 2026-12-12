const GLOBAL_ROOTS = ['globalThis', 'global', 'self', 'window'];
const MODULE_BUILTINS = new Set(['node:module', 'module']);

export function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit);
    return;
  }
  if (typeof node.type === 'string') {
    visit(node);
  }
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const child = node[key];
    if (child && typeof child === 'object') walkAst(child, visit);
  }
}

export function unwrapExpr(node, { unwrapAwait = false, unwrapSequence = false } = {}) {
  let current = node;
  while (current) {
    if (
      current.type === 'ParenthesizedExpression' ||
      current.type === 'TSAsExpression' ||
      current.type === 'TSSatisfiesExpression' ||
      current.type === 'TSTypeAssertion' ||
      current.type === 'TSNonNullExpression' ||
      current.type === 'ChainExpression'
    ) {
      current = current.expression;
      continue;
    }
    if (unwrapAwait && current.type === 'AwaitExpression') {
      current = current.argument;
      continue;
    }
    if (unwrapSequence && current.type === 'SequenceExpression' && current.expressions.length > 0) {
      current = current.expressions[current.expressions.length - 1];
      continue;
    }
    break;
  }
  return current;
}

export function extractStaticString(node, stringConstants = null) {
  const expr = unwrapExpr(node);
  if (!expr) return undefined;
  if (expr.type === 'Literal' && typeof expr.value === 'string') {
    return expr.value;
  }
  if (expr.type === 'TemplateLiteral' && expr.expressions.length === 0 && expr.quasis.length === 1) {
    const quasi = expr.quasis[0];
    return quasi.value.cooked ?? quasi.value.raw;
  }
  if (expr.type === 'BinaryExpression' && expr.operator === '+') {
    const left = extractStaticString(expr.left, stringConstants);
    const right = extractStaticString(expr.right, stringConstants);
    if (left !== undefined && right !== undefined) return left + right;
    return undefined;
  }
  if (stringConstants && expr.type === 'Identifier' && stringConstants.has(expr.name)) {
    return stringConstants.get(expr.name);
  }
  return undefined;
}

export function memberPropertyName(node, stringConstants = null) {
  if (!node || node.type !== 'MemberExpression') return undefined;
  if (!node.computed && node.property?.type === 'Identifier') return node.property.name;
  if (node.computed) return extractStaticString(node.property, stringConstants);
  return undefined;
}

function patternPropertyKey(prop, stringConstants) {
  if (!prop || prop.type !== 'Property') return undefined;
  if (!prop.computed && prop.key?.type === 'Identifier') return prop.key.name;
  if (!prop.computed && prop.key?.type === 'Literal' && typeof prop.key.value === 'string') return prop.key.value;
  if (prop.computed) return extractStaticString(prop.key, stringConstants);
  return undefined;
}

function unwrapBindingTarget(node) {
  let current = node;
  while (current && current.type === 'AssignmentPattern') {
    current = current.left;
  }
  return current;
}

function collectStringConstants(program) {
  const values = new Map();
  const seen = new Set();
  const conflicted = new Set();

  walkAst(program, node => {
    if (node.type !== 'VariableDeclaration') return;
    for (const decl of node.declarations) {
      if (decl.id?.type !== 'Identifier') continue;
      const name = decl.id.name;
      if (seen.has(name) || node.kind !== 'const') {
        conflicted.add(name);
        values.delete(name);
        continue;
      }
      seen.add(name);
      const lit = extractStaticString(decl.init);
      if (lit !== undefined) values.set(name, lit);
    }
  });

  for (const name of conflicted) values.delete(name);
  return values;
}

function addIfNew(set, value) {
  if (set.has(value)) return false;
  set.add(value);
  return true;
}

export function createLoaderContext(program) {
  const stringConstants = collectStringConstants(program);
  const state = {
    stringConstants,
    globalAliases: new Set(GLOBAL_ROOTS),
    processAliases: new Set(['process']),
    reflectGetAliases: new Set(),
    moduleNamespaces: new Set(),
    createRequireFactories: new Set(['createRequire']),
    createRequireInstances: new Set(),
    createRequireResolveAliases: new Set(),
    getBuiltinModuleAliases: new Set(),
    evalAliases: new Set(['eval']),
    functionCtorAliases: new Set(['Function']),
    dynamicProcessAliases: new Set(),
    dynamicGlobalAliases: new Set(),
  };

  // Seed from static imports of node:module / module
  walkAst(program, node => {
    if (node.type !== 'ImportDeclaration') return;
    if (!MODULE_BUILTINS.has(node.source?.value)) return;
    if (node.importKind === 'type') return;
    for (const spec of node.specifiers) {
      if (spec.importKind === 'type') continue;
      if (spec.type === 'ImportSpecifier') {
        const imported = spec.imported?.type === 'Identifier' ? spec.imported.name : spec.imported?.value;
        if (imported === 'createRequire' && spec.local?.type === 'Identifier') {
          state.createRequireFactories.add(spec.local.name);
        }
      } else if (
        (spec.type === 'ImportNamespaceSpecifier' || spec.type === 'ImportDefaultSpecifier') &&
        spec.local?.type === 'Identifier'
      ) {
        state.moduleNamespaces.add(spec.local.name);
      }
    }
  });

  const isGlobalExpr = node => {
    const expr = unwrapExpr(node, { unwrapSequence: true });
    return expr?.type === 'Identifier' && state.globalAliases.has(expr.name);
  };

  const isReflectGetCall = node => {
    const expr = unwrapExpr(node, { unwrapSequence: true });
    if (!expr || expr.type !== 'CallExpression') return false;
    const callee = unwrapExpr(expr.callee, { unwrapSequence: true });
    if (!callee) return false;
    if (callee.type === 'Identifier' && state.reflectGetAliases.has(callee.name)) return true;
    if (callee.type === 'MemberExpression') {
      const obj = unwrapExpr(callee.object, { unwrapSequence: true });
      const prop = memberPropertyName(callee, stringConstants);
      if (prop === 'get' && obj?.type === 'Identifier' && obj.name === 'Reflect') return true;
    }
    return false;
  };

  const getReflectGetTargetAndKey = node => {
    const expr = unwrapExpr(node, { unwrapSequence: true });
    if (!isReflectGetCall(expr)) return null;
    const target = unwrapExpr(expr.arguments[0], { unwrapSequence: true });
    const keyNode = expr.arguments[1];
    const keyName = extractStaticString(keyNode, stringConstants);
    return { target, keyNode, keyName };
  };

  const isProcessExpr = node => {
    const expr = unwrapExpr(node, { unwrapSequence: true });
    if (!expr) return false;
    if (expr.type === 'Identifier' && state.processAliases.has(expr.name)) return true;
    if (expr.type === 'MemberExpression') {
      return isGlobalExpr(expr.object) && memberPropertyName(expr, stringConstants) === 'process';
    }
    const reflect = getReflectGetTargetAndKey(expr);
    return Boolean(reflect && isGlobalExpr(reflect.target) && reflect.keyName === 'process');
  };

  const isReflectGetExpr = node => {
    const expr = unwrapExpr(node, { unwrapSequence: true });
    if (!expr) return false;
    if (expr.type === 'Identifier' && state.reflectGetAliases.has(expr.name)) return true;
    if (expr.type === 'MemberExpression') {
      const obj = unwrapExpr(expr.object, { unwrapSequence: true });
      return obj?.type === 'Identifier' && obj.name === 'Reflect' && memberPropertyName(expr, stringConstants) === 'get';
    }
    return false;
  };

  const isCreateRequireFactoryExpr = node => {
    const expr = unwrapExpr(node, { unwrapSequence: true });
    if (!expr) return false;
    if (expr.type === 'Identifier' && state.createRequireFactories.has(expr.name)) return true;
    if (expr.type === 'MemberExpression' && memberPropertyName(expr, stringConstants) === 'createRequire') return true;
    const reflect = getReflectGetTargetAndKey(expr);
    return Boolean(reflect && reflect.keyName === 'createRequire');
  };

  const isCreateRequireCall = node => {
    const expr = unwrapExpr(node, { unwrapSequence: true });
    if (!expr || expr.type !== 'CallExpression') return false;
    const callee = unwrapExpr(expr.callee, { unwrapSequence: true });
    if (isCreateRequireFactoryExpr(callee)) return true;
    if (callee?.type === 'MemberExpression') {
      const prop = memberPropertyName(callee, stringConstants);
      if ((prop === 'call' || prop === 'apply') && isCreateRequireFactoryExpr(callee.object)) return true;
    }
    return false;
  };

  const isCreateRequireInstanceExpr = node => {
    const expr = unwrapExpr(node, { unwrapSequence: true });
    if (!expr) return false;
    if (expr.type === 'Identifier' && state.createRequireInstances.has(expr.name)) return true;
    return isCreateRequireCall(expr);
  };

  const isCreateRequireResolveExpr = node => {
    const expr = unwrapExpr(node, { unwrapSequence: true });
    if (!expr) return false;
    if (expr.type === 'Identifier' && state.createRequireResolveAliases.has(expr.name)) return true;
    if (expr.type === 'MemberExpression') {
      return isCreateRequireInstanceExpr(expr.object) && memberPropertyName(expr, stringConstants) === 'resolve';
    }
    const reflect = getReflectGetTargetAndKey(expr);
    return Boolean(reflect && isCreateRequireInstanceExpr(reflect.target) && reflect.keyName === 'resolve');
  };

  const isGetBuiltinModuleExpr = node => {
    const expr = unwrapExpr(node, { unwrapSequence: true });
    if (!expr) return false;
    if (expr.type === 'Identifier' && state.getBuiltinModuleAliases.has(expr.name)) return true;
    if (expr.type === 'MemberExpression' && memberPropertyName(expr, stringConstants) === 'getBuiltinModule') {
      return true;
    }
    const reflect = getReflectGetTargetAndKey(expr);
    return Boolean(reflect && reflect.keyName === 'getBuiltinModule');
  };

  const isEvalExpr = node => {
    const expr = unwrapExpr(node, { unwrapSequence: true });
    if (!expr) return false;
    if (expr.type === 'Identifier' && state.evalAliases.has(expr.name)) return true;
    if (expr.type === 'MemberExpression') {
      return isGlobalExpr(expr.object) && memberPropertyName(expr, stringConstants) === 'eval';
    }
    const reflect = getReflectGetTargetAndKey(expr);
    return Boolean(reflect && isGlobalExpr(reflect.target) && reflect.keyName === 'eval');
  };

  const isFunctionCtorExpr = node => {
    const expr = unwrapExpr(node, { unwrapSequence: true });
    if (!expr) return false;
    if (expr.type === 'Identifier' && state.functionCtorAliases.has(expr.name)) return true;
    if (expr.type === 'MemberExpression') {
      return isGlobalExpr(expr.object) && memberPropertyName(expr, stringConstants) === 'Function';
    }
    const reflect = getReflectGetTargetAndKey(expr);
    return Boolean(reflect && isGlobalExpr(reflect.target) && reflect.keyName === 'Function');
  };

  const isDynamicProcessLookupExpr = node => {
    const expr = unwrapExpr(node, { unwrapSequence: true });
    if (!expr) return false;
    if (expr.type === 'Identifier' && state.dynamicProcessAliases.has(expr.name)) return true;
    if (expr.type === 'MemberExpression' && expr.computed && isProcessExpr(expr.object)) {
      return extractStaticString(expr.property, stringConstants) === undefined;
    }
    const reflect = getReflectGetTargetAndKey(expr);
    return Boolean(reflect && isProcessExpr(reflect.target) && reflect.keyName === undefined);
  };

  const isDynamicGlobalLookupExpr = node => {
    const expr = unwrapExpr(node, { unwrapSequence: true });
    if (!expr) return false;
    if (expr.type === 'Identifier' && state.dynamicGlobalAliases.has(expr.name)) return true;
    if (expr.type === 'MemberExpression' && expr.computed && isGlobalExpr(expr.object)) {
      return extractStaticString(expr.property, stringConstants) === undefined;
    }
    const reflect = getReflectGetTargetAndKey(expr);
    return Boolean(reflect && isGlobalExpr(reflect.target) && reflect.keyName === undefined);
  };

  const isModuleNamespaceExpr = node => {
    const expr = unwrapExpr(node, { unwrapAwait: true, unwrapSequence: true });
    if (!expr) return false;
    if (expr.type === 'Identifier' && state.moduleNamespaces.has(expr.name)) return true;
    if (expr.type === 'ImportExpression') {
      const lit = extractStaticString(expr.source, stringConstants);
      return lit !== undefined && MODULE_BUILTINS.has(lit);
    }
    if (expr.type === 'CallExpression') {
      const callee = unwrapExpr(expr.callee, { unwrapSequence: true });
      const firstArg = extractStaticString(expr.arguments[0], stringConstants);
      if (firstArg !== undefined && MODULE_BUILTINS.has(firstArg)) {
        if (
          (callee?.type === 'Identifier' && callee.name === 'require') ||
          isGetBuiltinModuleExpr(callee) ||
          isCreateRequireInstanceExpr(callee)
        ) {
          return true;
        }
      }
    }
    return false;
  };

  const bindObjectPattern = (pattern, sourceKind) => {
    let changed = false;
    for (const prop of pattern.properties ?? []) {
      if (prop.type !== 'Property') continue;
      const key = patternPropertyKey(prop, stringConstants);
      const target = unwrapBindingTarget(prop.value);
      if (!target) continue;

      if (target.type === 'ObjectPattern') {
        if (sourceKind === 'global' && key === 'process') {
          changed = bindObjectPattern(target, 'process') || changed;
        }
        continue;
      }
      if (target.type !== 'Identifier') continue;

      if (sourceKind === 'global') {
        if (key === 'process') changed = addIfNew(state.processAliases, target.name) || changed;
        else if (key === 'eval') changed = addIfNew(state.evalAliases, target.name) || changed;
        else if (key === 'Function') changed = addIfNew(state.functionCtorAliases, target.name) || changed;
        else if (key === undefined) changed = addIfNew(state.dynamicGlobalAliases, target.name) || changed;
      } else if (sourceKind === 'process') {
        if (key === 'getBuiltinModule') changed = addIfNew(state.getBuiltinModuleAliases, target.name) || changed;
        else if (key === undefined) changed = addIfNew(state.dynamicProcessAliases, target.name) || changed;
      } else if (sourceKind === 'module') {
        if (key === 'createRequire') changed = addIfNew(state.createRequireFactories, target.name) || changed;
      } else if (sourceKind === 'requireInstance') {
        if (key === 'resolve') changed = addIfNew(state.createRequireResolveAliases, target.name) || changed;
      } else if (sourceKind === 'reflect') {
        if (key === 'get') changed = addIfNew(state.reflectGetAliases, target.name) || changed;
      }
    }
    return changed;
  };

  const propagateBinding = (lhs, rhs) => {
    if (!lhs || !rhs) return false;
    const target = unwrapBindingTarget(lhs);
    let changed = false;

    if (target.type === 'Identifier') {
      const name = target.name;
      if (isGlobalExpr(rhs)) changed = addIfNew(state.globalAliases, name) || changed;
      if (isProcessExpr(rhs)) changed = addIfNew(state.processAliases, name) || changed;
      if (isReflectGetExpr(rhs)) changed = addIfNew(state.reflectGetAliases, name) || changed;
      if (isModuleNamespaceExpr(rhs)) changed = addIfNew(state.moduleNamespaces, name) || changed;
      if (isCreateRequireFactoryExpr(rhs)) changed = addIfNew(state.createRequireFactories, name) || changed;
      if (isCreateRequireInstanceExpr(rhs)) changed = addIfNew(state.createRequireInstances, name) || changed;
      if (isCreateRequireResolveExpr(rhs)) changed = addIfNew(state.createRequireResolveAliases, name) || changed;
      if (isGetBuiltinModuleExpr(rhs)) changed = addIfNew(state.getBuiltinModuleAliases, name) || changed;
      if (isEvalExpr(rhs)) changed = addIfNew(state.evalAliases, name) || changed;
      if (isFunctionCtorExpr(rhs)) changed = addIfNew(state.functionCtorAliases, name) || changed;
      if (isDynamicProcessLookupExpr(rhs)) changed = addIfNew(state.dynamicProcessAliases, name) || changed;
      if (isDynamicGlobalLookupExpr(rhs)) changed = addIfNew(state.dynamicGlobalAliases, name) || changed;
      return changed;
    }

    if (target.type === 'ObjectPattern') {
      const unwrapped = unwrapExpr(rhs, { unwrapAwait: true, unwrapSequence: true });
      if (isGlobalExpr(unwrapped)) changed = bindObjectPattern(target, 'global') || changed;
      if (isProcessExpr(unwrapped)) changed = bindObjectPattern(target, 'process') || changed;
      if (isModuleNamespaceExpr(unwrapped)) changed = bindObjectPattern(target, 'module') || changed;
      if (isCreateRequireInstanceExpr(unwrapped)) changed = bindObjectPattern(target, 'requireInstance') || changed;
      if (unwrapped?.type === 'Identifier' && unwrapped.name === 'Reflect') {
        changed = bindObjectPattern(target, 'reflect') || changed;
      }
    }
    return changed;
  };

  // Fixed-point propagation over VariableDeclarator and AssignmentExpression
  for (let pass = 0; pass < 16; pass += 1) {
    let changed = false;
    walkAst(program, node => {
      if (node.type === 'VariableDeclarator' && node.init) {
        changed = propagateBinding(node.id, node.init) || changed;
      } else if (node.type === 'AssignmentExpression' && node.operator === '=') {
        changed = propagateBinding(node.left, node.right) || changed;
      }
    });
    if (!changed) break;
  }

  return {
    stringConstants,
    isProcessExpr,
    isGlobalExpr,
    isCreateRequireCall,
    isCreateRequireInstanceExpr,
    isCreateRequireResolveExpr,
    isGetBuiltinModuleExpr,
    isEvalExpr,
    isFunctionCtorExpr,
    isDynamicProcessLookupExpr,
    isDynamicGlobalLookupExpr,
  };
}
