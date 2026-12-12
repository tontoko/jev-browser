import assert from 'node:assert/strict';
import { parseSource } from './source-scanner.mjs';

export const REQUIRED_PRIVATE_FIELDS = {
  'src/browser.ts': ['apiKey', 'headers', 'baseURL', 'vision', 'judge'],
  'src/openai-decision.ts': ['endpoint', 'apiKey', 'headers'],
  'src/decision.ts': ['clientConfig', 'clientPromise'],
  'src/screen-judge.ts': ['apiKey', 'url'],
  'src/image-understanding.ts': ['endpoint', 'apiKey'],
  'src/replay/actor-pool.ts': ['credentials'],
};

export const CREDENTIAL_FIELD_RE =
  /^(?:.*(?:apiKey|api_key|secret|password|passwd|credential|authHeader|authorization|cdpHeader|cdpEndpoint|wsEndpoint|storageState|baseUrl|endpoint|clientConfig|clientPromise|privateKey|accessKey|sessionKey|extraHTTPHeaders|cookie).*|headers|(?:auth|access|refresh|bearer|session|api|csrf|id|oauth)?tokens?)$/i;

function walkAst(node, visit) {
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

function propertyName(keyNode) {
  if (!keyNode) return undefined;
  if (keyNode.type === 'Identifier') return keyNode.name;
  if (keyNode.type === 'Literal' && typeof keyNode.value === 'string') return keyNode.value;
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

/**
 * Inspects a single TypeScript module AST for `#private` field declarations and
 * non-`#` class properties or constructor parameter properties matching credential names.
 */
export function inspectModuleSecretFields(file, source) {
  const parsed = parseSource(file, source);
  const privateFields = new Set();
  const exposedProperties = [];

  walkAst(parsed.program, node => {
    if (node.type === 'PropertyDefinition') {
      if (node.key?.type === 'PrivateIdentifier') {
        privateFields.add(node.key.name);
        return;
      }
      const name = propertyName(node.key);
      if (name && CREDENTIAL_FIELD_RE.test(name)) {
        exposedProperties.push({ kind: 'property', name });
      }
      return;
    }

    if (node.type === 'TSParameterProperty') {
      const name = parameterPropertyName(node.parameter);
      if (name && CREDENTIAL_FIELD_RE.test(name)) {
        exposedProperties.push({ kind: 'parameter-property', name });
      }
    }
  });

  return { privateFields, exposedProperties };
}

/**
 * Verifies required JS `#private` fields on client modules and rejects any non-`#`
 * credential-named class property or parameter property across all scanned modules.
 */
export function checkSecretEncapsulation(filesWithSources, requiredPrivateFields = REQUIRED_PRIVATE_FIELDS) {
  const violations = [];
  const seenFiles = new Set();

  for (const [file, source] of filesWithSources) {
    seenFiles.add(file);
    const { privateFields, exposedProperties } = inspectModuleSecretFields(file, source);

    for (const required of requiredPrivateFields[file] ?? []) {
      if (!privateFields.has(required)) {
        violations.push(`${file} must declare JS #${required} private class field`);
      }
    }

    for (const exposed of exposedProperties) {
      violations.push(
        `${file} declares non-#private ${exposed.kind} "${exposed.name}" matching credential pattern; use a JS #private field`,
      );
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

  const poolMissingPrivate = checkSecretEncapsulation(
    [['src/replay/actor-pool.ts', 'export class ActorSessionPool { private readonly credentials = {}; /* #credentials */ }']],
    { 'src/replay/actor-pool.ts': ['credentials'] },
  );
  assert.equal(
    poolMissingPrivate.length,
    2,
    'mutation check: secret-encapsulation must reject missing #credentials and non-# credentials on ActorSessionPool',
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
