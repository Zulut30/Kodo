import { parse } from 'acorn';

function isRequireCall(node) {
  if (node.type !== 'CallExpression') return false;
  if (node.callee?.type === 'Identifier' && node.callee.name === 'require') return true;
  return (
    node.callee?.type === 'MemberExpression' &&
    node.callee.object?.name === 'require' &&
    node.callee.property?.name === 'resolve'
  );
}

function isDirectRequireParent(node, parent) {
  if (node.name !== 'require') return false;
  if (parent?.type === 'CallExpression' && parent.callee === node) return true;
  return parent?.type === 'MemberExpression' && parent.object === node && parent.property?.name === 'resolve';
}

function isCommonJsExports(node) {
  if (node.type === 'AssignmentExpression' && node.left?.name === 'exports') return true;
  if (node.type !== 'MemberExpression' || node.object?.type !== 'Identifier') return false;
  if (node.object.name === 'exports') return true;
  return (
    node.object.name === 'module' &&
    (node.computed ? node.property?.value === 'exports' : node.property?.name === 'exports')
  );
}

function inspectExports(node, exportNames, unknown) {
  if (node.type === 'ExportDefaultDeclaration') exportNames.add('default');
  if (node.type === 'ExportAllDeclaration') {
    if (node.exported) exportNames.add(node.exported.name ?? node.exported.value);
    else unknown('exports', 'export-star', node.start);
  }
  if (node.type === 'ExportNamedDeclaration') {
    for (const specifier of node.specifiers) exportNames.add(specifier.exported.name ?? specifier.exported.value);
    const declaration = node.declaration;
    if (declaration?.id?.name) exportNames.add(declaration.id.name);
    for (const item of declaration?.declarations || []) {
      if (item.id.type === 'Identifier') exportNames.add(item.id.name);
      else unknown('exports', 'export-pattern', item.start);
    }
  }
  if (isCommonJsExports(node)) unknown('exports', 'commonjs-exports', node.start);
}

function inspectNode(node, parent, { add, exportNames, unknown }) {
  if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type) && node.source)
    add(node.source, node.type === 'ImportDeclaration' ? 'import' : 'reexport', node);
  if (node.type === 'ImportExpression') add(node.source, 'dynamic-import', node);
  if (isRequireCall(node)) {
    if (node.arguments.length !== 1) unknown('dependency', 'computed-loader', node.start);
    else add(node.arguments[0], node.callee.type === 'Identifier' ? 'require' : 'require-resolve', node);
  }
  // Preserve CI's conservative treatment of custom/aliased loaders and eval.
  if (node.type === 'Identifier' && ['require', 'createRequire', 'eval', 'Function'].includes(node.name)) {
    if (!isDirectRequireParent(node, parent)) unknown('dependency', 'aliased-loader', node.start);
  }
  inspectExports(node, exportNames, unknown);
}

/** Inspect source as data. Occurrences retain UTF-16 AST offsets; nothing is loaded. */
export function inspectJavaScriptModule({ file, source }) {
  const dependencies = [],
    exportNames = new Set(),
    unsupported = [];
  const unknown = (scope, reason, offset) => unsupported.push({ scope, reason, offset });
  let ast;
  try {
    ast = parse(source, {
      ecmaVersion: 'latest',
      sourceType: file.endsWith('.cjs') ? 'script' : 'module',
      allowHashBang: true,
    });
  } catch {
    return {
      schemaVersion: 1,
      dependencies,
      exports: [],
      unsupported: [{ scope: 'dependency', reason: 'parse-error', offset: 0 }],
    };
  }
  const add = (value, kind, node) => {
    if (value?.type === 'Literal' && typeof value.value === 'string')
      dependencies.push({ specifier: value.value, kind, offset: node.start });
    else unknown('dependency', 'computed-loader', node.start);
  };
  const helpers = { add, exportNames, unknown };
  const stack = [[ast, null]];
  while (stack.length) {
    const [node, parent] = stack.pop();
    if (!node || typeof node !== 'object') continue;
    inspectNode(node, parent, helpers);
    for (const [key, value] of Object.entries(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      if (Array.isArray(value))
        for (let index = value.length - 1; index >= 0; index--) stack.push([value[index], node]);
      else if (value && typeof value === 'object') stack.push([value, node]);
    }
  }
  dependencies.sort((a, b) => a.offset - b.offset || compare(a.kind, b.kind) || compare(a.specifier, b.specifier));
  unsupported.sort((a, b) => a.offset - b.offset || compare(a.scope, b.scope) || compare(a.reason, b.reason));
  return { schemaVersion: 1, dependencies, exports: [...exportNames].sort(), unsupported };
}
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
