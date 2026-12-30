import ts from 'typescript';
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { toolBindings } from './toolBindings';

function inspect(path: string, code: string) {
  const file = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const problems: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(file);
      const attrs = node.attributes.properties.filter(ts.isJsxAttribute);
      const get = (key: string) => attrs.find(a => a.name.getText(file) === key);
      const role = get('role')?.initializer?.getText(file) ?? '';
      const field = /^(input|textarea|select)$/.test(tag);
      const interactive = field || /^(button|a|summary|option|area)$/.test(tag) ||
        /button|link|checkbox|radio|switch|slider|tab\b|menuitem|option|textbox|combobox|spinbutton|treeitem/.test(role) ||
        attrs.some(a => /^(onClick|onDoubleClick|onPointerDown|onMouseDown|onTouchStart|onChange|onInput|contentEditable)$/.test(a.name.getText(file)));
      if (interactive && /^[a-z]/.test(tag)) {
        const a = get('data-tool')?.initializer;
        const value = a && ts.isStringLiteral(a) ? a.text : '';
        const sensitive = /password|hidden|file/.test(get('type')?.initializer?.getText(file) ?? '');
        if (!Object.hasOwn(toolBindings, value) || (field && value === 'command') ||
            (sensitive && value !== 'protected') || (value === 'toolbox' && !path.endsWith('/DevToolbox.tsx')) ||
            (value === 'notes' && tag !== 'button') ||
            (value === 'search' && tag !== 'input') || (value === 'draft' && tag !== 'textarea') ||
            attrs.filter(attr => attr.name.getText(file) === 'data-tool').length !== 1) {
          problems.push(path + ':' + (file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1) +
            ' <' + tag + '> 需显式声明有效的 data-tool（见 toolBindings.ts）');
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return problems;
}

it('requires an explicit injection and extraction policy on every JSX control', () => {
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' })
    .filter(path => /\.[jt]sx$/.test(path) && !/\.(test|spec)\./.test(path));
  expect(files.length).toBeGreaterThan(0);
  expect(files.flatMap(path => inspect(path.replaceAll('\\', '/'), readFileSync('src/' + path, 'utf8')))).toEqual([]);
});

it('rejects missing, unknown, unsafe and dynamic bindings', () => {
  expect(inspect('Example.tsx', '<><button/><div role="button"/><input type="password" data-tool="draft"/><a data-tool="typo"/><span onClick={go} data-tool={x}/></>')).toHaveLength(5);
  expect(inspect('Example.tsx', '<button data-tool="command"/>')).toEqual([]);
});
