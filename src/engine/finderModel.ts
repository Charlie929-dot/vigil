export type FinderGroupId = 'nav' | 'action' | 'demo' | 'record' | 'request' | 'companion';

export const FINDER_GROUP_ORDER: readonly FinderGroupId[] = [
  'nav',
  'action',
  'demo',
  'record',
  'request',
  'companion',
];

export const FINDER_GROUP_LABELS: Record<FinderGroupId, string> = {
  nav: '页面导航',
  action: '快捷操作',
  demo: '功能演示',
  record: '审批记录',
  request: '申请额外时间',
  companion: '外部助手',
};

export interface FinderSection<T> {
  id: FinderGroupId;
  label: string;
  items: Array<T & { flatIndex: number }>;
}

export function groupFinderItems<T extends { group: FinderGroupId }>(
  items: readonly T[],
): { sections: FinderSection<T>[]; flat: T[] } {
  const buckets = new Map<FinderGroupId, T[]>();
  for (const item of items) {
    const list = buckets.get(item.group);
    if (list) list.push(item);
    else buckets.set(item.group, [item]);
  }

  const sections: FinderSection<T>[] = [];
  const flat: T[] = [];
  for (const id of FINDER_GROUP_ORDER) {
    const list = buckets.get(id);
    if (!list || list.length === 0) continue;
    const grouped = list.map((item) => {
      const flatIndex = flat.length;
      flat.push(item);
      return { ...item, flatIndex };
    });
    sections.push({ id, label: FINDER_GROUP_LABELS[id], items: grouped });
  }
  return { sections, flat };
}
