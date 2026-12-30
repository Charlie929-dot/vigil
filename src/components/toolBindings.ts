// Each declaration must describe BOTH tools, even if the control owns no data.
// A more specific live target (e.g. the selected tab) takes precedence.
type Policy = {
  inject: 'none' | 'text' | 'note' | 'target';
  take: 'none' | 'text' | 'note' | 'undo';
  reason: string;
};
export const toolBindings = {
  command: { inject: 'none', take: 'none', reason: '操作控件，无独立数据' },
  settings: { inject: 'none', take: 'none', reason: '配置或提交字段，需通过原操作修改' },
  protected: { inject: 'none', take: 'none', reason: '受保护字段，禁止读取和写入' },
  readonly: { inject: 'none', take: 'none', reason: '只读内容' },
  toolbox: { inject: 'none', take: 'none', reason: '工具栏自身' },
  search: { inject: 'text', take: 'text', reason: '搜索词' },
  draft: { inject: 'text', take: 'text', reason: '草稿' },
  notes: { inject: 'note', take: 'note', reason: '单条备注' },
  state: { inject: 'target', take: 'undo', reason: '当前状态没有可撤回的注入' },
} as const satisfies Record<string, Policy>;
export type ToolBinding = keyof typeof toolBindings;
export function bindingFor(el: Element) {
  const name = el.getAttribute('data-tool');
  return name && Object.hasOwn(toolBindings, name) ? toolBindings[name as ToolBinding] : undefined;
}
