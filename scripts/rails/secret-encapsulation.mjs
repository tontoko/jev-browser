import assert from 'node:assert/strict';
import { parseSource } from './source-scanner.mjs';

export const REQUIRED_PRIVATE_FIELDS = {
  'src/browser.ts': ['apiKey', 'headers', 'baseURL', 'vision', 'judge'],
  'src/openai-decision.ts': ['endpoint', 'apiKey', 'headers'],
  'src/decision.ts': ['clientConfig', 'clientPromise'],
  'src/screen-judge.ts': ['apiKey', 'url'],
  'src/image-understanding.ts': ['endpoint', 'apiKey'],
  'src/replay/actor-pool.ts': ['browserOptions', 'actorOptions', 'contextOptions', 'actorContextOptions'],
};

export const CREDENTIAL_FIELD_RE =
  /^(?:.*(?:apiKey|api_key|secret|password|passwd|credential|authHeader|authorization|cdpHeader|cdpEndpoint|wsEndpoint|storageState|baseUrl|endpoint|clientConfig|clientPromise|privateKey|accessKey|sessionKey|extraHTTPHeaders|cookie|browserOptions|actorOptions|contextOptions|actorContextOptions).*|headers|(?:auth|access|refresh|bearer|session|api|csrf|id|oauth)?tokens?)$/i;

export const WRAPPER_OPTION_FIELD_RE = /^(?:.*(?:options|opts)|(?:raw|client|browser|actor|context|pool)Config)$/i;

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit);
    return;
  }
  if (typeof node.type === 'string') {
    if (visit(node) === false) return;
  }
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const child = node[key];
    if (child && typeof child === 'object') walkAst(child, visit);
  }
}

function unwrapExpr(node) {
  let current = node;
  while (
    current &&
    (current.type === 'ParenthesizedExpression' ||
      current.type === 'TSAsExpression' ||
      current.type === 'TSSatisfiesExpression' ||
      current.type === 'TSTypeAssertion' ||
      current.type === 'TSNonNullExpression')
  ) {
    current = current.expression;
  }
  return current;
}

function isWellKnownSymbol(keyNode) {
  const expr = unwrapExpr(keyNode);
  return Boolean(
    expr &&
      expr.type === 'MemberExpression' &&
      !expr.computed &&
      expr.object?.type === 'Identifier' &&
      expr.object.name === 'Symbol',
  );
}

function propertyName(keyNode, computed = false) {
  const expr = unwrapExpr(keyNode);
  if (!expr) return undefined;
  if (!computed && expr.type === 'Identifier') return expr.name;
  if (expr.type === 'Literal' && typeof expr.value === 'string') return expr.value;
  if (expr.type === 'TemplateLiteral' && expr.expressions.length === 0 && expr.quasis.length === 1) {
    const quasi = expr.quasis[0];
    return quasi.value.cooked ?? quasi.value.raw;
  }
  return undefined;
}

function parameterPropertyName(paramNode) {
  if (!paramNode) return undefined;
  if (paramNode.type === 'Identifier') return paramNode.name;
  if (paramNode.type === 'AssignmentPattern' && paramNode.left?.type === 'Identifier') {
    return paramNode.left.name;
  }
  return undefined;
}

function isSanitizerCall(node) {
  const expr = unwrapExpr(node);
  if (!expr || expr.type !== 'CallExpression') return false;
  const callee = unwrapExpr(expr.callee);
  if (!callee) return false;
  if (callee.type === 'Identifier') return /^sanitize[A-Z]/.test(callee.name);
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property?.type === 'Identifier') {
    return /^sanitize[A-Z]/.test(callee.property.name);
  }
  return false;
}

function assignedThisPropertyName(leftNode) {
  const expr = unwrapExpr(leftNode);
  if (!expr || expr.type !== 'MemberExpression' || expr.object?.type !== 'ThisExpression') {
    return undefined;
  }
  return propertyName(expr.property, Boolean(expr.computed));
}

function isWrapperPropertySanitized(classNode, propNode, propName) {
  if (propNode.value && !isSanitizerCall(propNode.value)) {
    return false;
  }
  let sanitizedAssignmentCount = propNode.value && isSanitizerCall(propNode.value) ? 1 : 0;
  let hasUnsanitizedAssignment = false;

  for (const member of classNode.body?.body ?? []) {
    if (member.type !== 'MethodDefinition') continue;
    walkAst(member.value, node => {
      if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') return false;
      if (node.type === 'AssignmentExpression') {
        const target = assignedThisPropertyName(node.left);
        if (target === propName) {
          if (node.operator === '=' && isSanitizerCall(node.right)) {
            sanitizedAssignmentCount += 1;
          } else {
            hasUnsanitizedAssignment = true;
          }
        }
      }
      return undefined;
    });
  }

  return sanitizedAssignmentCount > 0 && !hasUnsanitizedAssignment;
}

function collectExportedClasses(program) {
  const topLevelClasses = new Map();
  const exported = new Set();

  for (const stmt of program.body ?? []) {
    if (stmt.type === 'ClassDeclaration' && stmt.id?.name) {
      topLevelClasses.set(stmt.id.name, stmt);
    } else if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.declaration?.type === 'ClassDeclaration') {
        exported.add(stmt.declaration);
      } else if (stmt.declaration?.type === 'VariableDeclaration') {
        for (const decl of stmt.declaration.declarations ?? []) {
          const init = unwrapExpr(decl.init);
          if (init?.type === 'ClassExpression') exported.add(init);
        }
      }
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      const decl = unwrapExpr(stmt.declaration);
      if (decl?.type === 'ClassDeclaration' || decl?.type === 'ClassExpression') {
        exported.add(decl);
      }
    }
  }

  for (const stmt of program.body ?? []) {
    if (stmt.type === 'ExportNamedDeclaration' && !stmt.source) {
      for (const spec of stmt.specifiers ?? []) {
        const localName = spec.local?.name;
        if (localName && topLevelClasses.has(localName)) {
          exported.add(topLevelClasses.get(localName));
        }
      }
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      const decl = unwrapExpr(stmt.declaration);
      if (decl?.type === 'Identifier' && topLevelClasses.has(decl.name)) {
        exported.add(topLevelClasses.get(decl.name));
      }
    }
  }

  return [...exported];
}

function collectClassPrivateFields(classNode) {
  const fields = new Set();
  for (const member of classNode.body?.body ?? []) {
    if (member.type === 'PropertyDefinition' && member.key?.type === 'PrivateIdentifier') {
      fields.add(member.key.name);
    }
  }
  return fields;
}

function keySnippet(source, keyNode) {
  if (typeof keyNode?.start === 'number' && typeof keyNode?.end === 'number') {
    return source.slice(keyNode.start, keyNode.end).trim();
  }
  return '<computed>';
}

/**
 * Inspects a single TypeScript module AST for `#private` field declarations on exported classes
 * and non-`#` class properties, getters, computed keys, credential wrappers, or constructor
 * parameter properties matching credential patterns.
 */
export function inspectModuleSecretFields(file, source, options = {}) {
  const { isProtectedModule = false } = options;
  const parsed = parseSource(file, source);
  const exportedClasses = collectExportedClasses(parsed.program).map(cls => ({
    name: cls.id?.name ?? '<default>',
    privateFields: collectClassPrivateFields(cls),
  }));
  const privateFields = new Set();
  for (const cls of exportedClasses) {
    for (const field of cls.privateFields) privateFields.add(field);
  }
  const exposedProperties = [];

  walkAst(parsed.program, node => {
    if (node.type !== 'ClassDeclaration' && node.type !== 'ClassExpression') return;

    for (const member of node.body?.body ?? []) {
      if (member.type === 'PropertyDefinition') {
        if (member.key?.type === 'PrivateIdentifier') continue;
        const name = propertyName(member.key, Boolean(member.computed));
        if (member.computed && name === undefined) {
          if (!isWellKnownSymbol(member.key)) {
            exposedProperties.push({ kind: 'computed-property', name: keySnippet(source, member.key) });
          }
          continue;
        }
        if (name && CREDENTIAL_FIELD_RE.test(name)) {
          exposedProperties.push({ kind: 'property', name });
        } else if (isProtectedModule && name && WRAPPER_OPTION_FIELD_RE.test(name)) {
          if (!isWrapperPropertySanitized(node, member, name)) {
            exposedProperties.push({ kind: 'wrapper-property', name });
          }
        }
        continue;
      }

      if (member.type === 'MethodDefinition' && member.kind === 'get') {
        if (member.key?.type === 'PrivateIdentifier') continue;
        const name = propertyName(member.key, Boolean(member.computed));
        if (member.computed && name === undefined) {
          if (!isWellKnownSymbol(member.key)) {
            exposedProperties.push({ kind: 'computed-getter', name: keySnippet(source, member.key) });
          }
          continue;
        }
        if (name && (CREDENTIAL_FIELD_RE.test(name) || (isProtectedModule && WRAPPER_OPTION_FIELD_RE.test(name)))) {
          exposedProperties.push({ kind: 'getter', name });
        }
        continue;
      }

      if (member.type === 'MethodDefinition' && member.kind === 'constructor') {
        for (const param of member.value?.params ?? []) {
          if (param.type !== 'TSParameterProperty') continue;
          const name = parameterPropertyName(param.parameter);
          if (name && (CREDENTIAL_FIELD_RE.test(name) || (isProtectedModule && WRAPPER_OPTION_FIELD_RE.test(name)))) {
            exposedProperties.push({ kind: 'parameter-property', name });
          }
        }
      }
    }
  });

  return { privateFields, exportedClasses, exposedProperties };
}

/**
 * Verifies required JS `#private` fields on exported classes of protected modules and rejects
 * any non-`#` credential-named class property, getter, unresolved computed key, unsanitized
 * wrapper options property, or parameter property across all scanned modules.
 */
export function checkSecretEncapsulation(filesWithSources, requiredPrivateFields = REQUIRED_PRIVATE_FIELDS) {
  const violations = [];
  const seenFiles = new Set();

  for (const [file, source] of filesWithSources) {
    seenFiles.add(file);
    const requiredFields = requiredPrivateFields[file] ?? [];
    const isProtectedModule = Object.hasOwn(requiredPrivateFields, file);
    const { exportedClasses, exposedProperties } = inspectModuleSecretFields(file, source, { isProtectedModule });

    if (requiredFields.length > 0) {
      const satisfiedByExported = exportedClasses.some(cls =>
        requiredFields.every(required => cls.privateFields.has(required)),
      );
      if (!satisfiedByExported) {
        let bestClass = null;
        let bestCount = -1;
        for (const cls of exportedClasses) {
          const count = requiredFields.filter(required => cls.privateFields.has(required)).length;
          if (count > bestCount) {
            bestCount = count;
            bestClass = cls;
          }
        }
        for (const required of requiredFields) {
          if (!bestClass || !bestClass.privateFields.has(required)) {
            violations.push(`${file} must declare JS #${required} private class field on an exported class`);
          }
        }
      }
    }

    for (const exposed of exposedProperties) {
      if (exposed.kind === 'computed-property' || exposed.kind === 'computed-getter') {
        violations.push(
          `${file} declares unresolved ${exposed.kind} "[${exposed.name}]"; use a static non-credential name or JS #private field`,
        );
      } else if (exposed.kind === 'wrapper-property') {
        violations.push(
          `${file} declares unsanitized non-#private ${exposed.kind} "${exposed.name}" on a protected module; store credentials in JS #private fields or sanitize via sanitize*()`,
        );
      } else {
        violations.push(
          `${file} declares non-#private ${exposed.kind} "${exposed.name}" matching credential pattern; use a JS #private field`,
        );
      }
    }
  }

  for (const file of Object.keys(requiredPrivateFields)) {
    if (!seenFiles.has(file)) {
      violations.push(`required secret-encapsulation module missing from scan: ${file}`);
    }
  }

  return violations;
}

/** Runs mutation self-checks to prove the AST checker catches real bypasses and ignores decoys. */
export function runSecretEncapsulationSelfChecks() {
  const commentDecoy = checkSecretEncapsulation(
    [['src/browser.ts', 'export class JevBrowser { /* #apiKey #headers #baseURL #vision #judge */ }']],
    { 'src/browser.ts': ['apiKey', 'headers', 'baseURL', 'vision', 'judge'] },
  );
  assert.equal(
    commentDecoy.length,
    5,
    'mutation check: secret-encapsulation must reject comment-only #private decoys',
  );

  const stringDecoy = checkSecretEncapsulation(
    [['src/openai-decision.ts', 'export class OpenAIDecisionEngine { readonly label = "#endpoint #apiKey #headers"; }']],
    { 'src/openai-decision.ts': ['endpoint', 'apiKey', 'headers'] },
  );
  assert.equal(
    stringDecoy.length,
    3,
    'mutation check: secret-encapsulation must reject string-literal #private decoys',
  );

  const publicCredentialProp = checkSecretEncapsulation(
    [
      [
        'src/example.ts',
        'export class Client { private readonly endpoint = "https://x"; public headers?: Record<string, string>; private clientPromise?: Promise<unknown>; }',
      ],
    ],
    {},
  );
  assert.equal(
    publicCredentialProp.length,
    3,
    'mutation check: secret-encapsulation must reject non-# credential class properties',
  );

  const ctorParamProp = checkSecretEncapsulation(
    [['src/example.ts', 'export class Client { constructor(private readonly apiKey?: string, readonly cdpHeaders?: Record<string, string>) {} }']],
    {},
  );
  assert.equal(
    ctorParamProp.length,
    2,
    'mutation check: secret-encapsulation must reject credential constructor parameter properties',
  );

  // Bypass 1: Getter exposing a credential field
  const getterBypass = checkSecretEncapsulation(
    [['src/example.ts', 'export class Client { readonly #apiKey = "k"; get apiKey() { return this.#apiKey; } }']],
    {},
  );
  assert.equal(
    getterBypass.length,
    1,
    'mutation check: secret-encapsulation must reject getters matching credential patterns',
  );

  // Bypass 2: Static TemplateLiteral computed key
  const templateKeyBypass = checkSecretEncapsulation(
    [['src/example.ts', 'export class Client { readonly [`apiKey`] = "k"; get [`headers`]() { return {}; } }']],
    {},
  );
  assert.equal(
    templateKeyBypass.length,
    2,
    'mutation check: secret-encapsulation must reject static TemplateLiteral credential keys',
  );

  // Bypass 3: Unresolved computed identifier key on property and getter
  const computedIdBypass = checkSecretEncapsulation(
    [['src/example.ts', 'const k = "apiKey"; export class Client { readonly [k] = "secret"; get [k]() { return "secret"; } }']],
    {},
  );
  assert.equal(
    computedIdBypass.length,
    2,
    'mutation check: secret-encapsulation must reject unresolved computed identifier keys',
  );

  // Bypass 4: Unsanitized wrapper options property on a protected module
  const wrapperBypass = checkSecretEncapsulation(
    [
      [
        'src/replay/actor-pool.ts',
        'export class ActorSessionPool { private readonly options: Record<string, unknown>; readonly #browserOptions = {}; readonly #actorOptions = {}; readonly #contextOptions = {}; readonly #actorContextOptions = {}; constructor(options: Record<string, unknown>) { this.options = options; } }',
      ],
    ],
    { 'src/replay/actor-pool.ts': ['browserOptions', 'actorOptions', 'contextOptions', 'actorContextOptions'] },
  );
  assert.equal(
    wrapperBypass.length,
    1,
    'mutation check: secret-encapsulation must reject unsanitized wrapper options properties on protected modules',
  );

  // Positive control for sanitized options property (JevBrowser pattern)
  const sanitizedWrapper = checkSecretEncapsulation(
    [
      [
        'src/browser.ts',
        'function sanitizeBrowserOptions(o: Record<string, unknown>) { return { ...o }; } export class JevBrowser { private readonly options: Record<string, unknown>; readonly #apiKey?: string; constructor(options: Record<string, unknown>) { this.options = sanitizeBrowserOptions(options); this.#apiKey = String(options.apiKey ?? ""); } }',
      ],
    ],
    { 'src/browser.ts': ['apiKey'] },
  );
  assert.deepEqual(
    sanitizedWrapper,
    [],
    'mutation check: sanitized options property via sanitizeBrowserOptions() must pass',
  );

  // Bypass 5: Non-exported decoy class holding required #private fields
  const decoyClassBypass = checkSecretEncapsulation(
    [
      [
        'src/openai-decision.ts',
        'class Decoy { readonly #endpoint = ""; readonly #apiKey = ""; readonly #headers = {}; } export class OpenAIDecisionEngine { readonly model = "m"; }',
      ],
    ],
    { 'src/openai-decision.ts': ['endpoint', 'apiKey', 'headers'] },
  );
  assert.equal(
    decoyClassBypass.length,
    3,
    'mutation check: secret-encapsulation must reject non-exported decoy classes satisfying required #private fields',
  );

  const validClient = checkSecretEncapsulation(
    [
      [
        'src/openai-decision.ts',
        'export class OpenAIDecisionEngine { readonly #endpoint: string; readonly #apiKey?: string; readonly #headers: Record<string, string>; readonly model = "m"; constructor() { this.#endpoint = ""; this.#headers = {}; } }',
      ],
    ],
    { 'src/openai-decision.ts': ['endpoint', 'apiKey', 'headers'] },
  );
  assert.deepEqual(validClient, [], 'mutation check: valid #private declarations must pass');
}
