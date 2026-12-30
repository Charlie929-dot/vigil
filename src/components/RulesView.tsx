import { useRef } from 'react';
import '../styles/ruleEditor.css';
import { RulesAppSection } from './rules/RulesAppSection';
import { RulesDomainSection } from './rules/RulesDomainSection';
import { RulesHeader } from './rules/RulesHeader';
import { RulesContextMenu, RulesDragGhost, RulesNewGroupModal } from './rules/RulesOverlays';
import { RulesScheduleSection } from './rules/RulesScheduleSection';
import { useRulesController } from './rules/useRulesController';
import type { RulesFeedbackFn, RulesViewProps } from './rules/rulesModel';

export { parseDomainBatch } from './rules/rulesModel';

export function RulesView(props: RulesViewProps) {
  const c = useRulesController(props);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const feedback: RulesFeedbackFn = (field) =>
    c.invalid?.field === field ? (
      <span className="rule-feedback" id="rule-feedback" role="alert">
        {c.invalid.message}
      </span>
    ) : null;

  const handleTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
    const count = c.categories.length;
    let next = -1;
    if (e.key === 'ArrowRight') next = (idx + 1) % count;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + count) % count;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = count - 1;
    if (next >= 0) {
      e.preventDefault();
      c.switchCategory(next);
      tabRefs.current[next]?.focus();
    }
  };

  return (
    <div ref={c.pageRoot} className="rule-pages" onDragStart={(e) => e.preventDefault()}>
      <RulesHeader c={c} />
      <div className="rule-body" onInput={() => c.setInvalid(undefined)} inert={c.saving || Boolean(c.stale)} data-tool="command">
        <nav className="rule-selector" aria-label="规则类别" data-tour="rules-tabs">
          <span
            className="rule-cursor"
            aria-hidden="true"
            style={{ transform: `translateX(calc(${c.category * 100}% + ${c.category * 6}px))` }}
          />
          {c.categories.map(([label, Icon], i) => (
            <button
              key={label}
              ref={(el) => { tabRefs.current[i] = el; }}
              data-tour={`rules-tab-${i}`}
              aria-pressed={c.category === i}
              onClick={() => c.switchCategory(i)}
              onKeyDown={(e) => handleTabKeyDown(e, i)} data-tool="command"
            >
              <Icon size={17} />
              <span>{label}</span>
              {c.dirtyCategories[i] && (
                <span className="rule-tab-dirty" aria-label="有未保存变更" title="此分类有未保存变更" />
              )}
            </button>
          ))}
        </nav>
        {c.category === 0 && <RulesScheduleSection c={c} />}
        {c.category === 1 && <RulesAppSection c={c} feedback={feedback} />}
        {c.category === 2 && <RulesDomainSection c={c} feedback={feedback} />}
      </div>
      <RulesContextMenu c={c} />
      <RulesNewGroupModal c={c} feedback={feedback} />
      <RulesDragGhost c={c} />
    </div>
  );
}
