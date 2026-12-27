import { useId, useState, type FormEvent } from 'react';
import { Plus, X } from 'lucide-react';
import type { FocusTask, PolicyConfig } from '../types';
import { cleanExpectedDomains } from '../../server/goal-expectation.js';
import {
  FOCUS_OFF_TARGET_GRACE_MS,
  GOAL_EXPECTED_APP_GROUP_MAX_LENGTH,
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH,
  GOAL_EXPECTED_MAX_DOMAINS,
} from '../../server/limits.js';
import { normalizeDomainInput } from '../engine/setupGuides';
import { isFocusAppProcess } from '../engine/focusExpectation';
import {
  RECOGNIZED_BROWSERS,
  formatAppLabel,
  normalizeDomainList,
  normalizeProcessName,
} from '../engine/policy';

const INVALID_DOMAIN = '请输入有效域名，如 mooc.example';
const domainLimitMessage = () => `最多 ${GOAL_EXPECTED_MAX_DOMAINS} 个预期网站`;

function parseDomainInput(raw: string): { values: string[]; invalid: boolean } {
  const tokens = raw
    .split(/[\s,，;；、]+/)
    .map((token) => token.trim())
    .filter(Boolean);
  const values: string[] = [];
  let invalid = false;
  for (const token of tokens) {
    try {
      const clean = cleanExpectedDomains([normalizeDomainInput(token)])?.[0];
      if (clean) {
        if (!values.includes(clean)) values.push(clean);
      } else {
        invalid = true;
      }
    } catch {
      invalid = true;
    }
  }
  return { values, invalid };
}

function initialDomains(task: FocusTask): string[] {
  try {
    return cleanExpectedDomains(task.expectedDomains) ?? [];
  } catch {
    return normalizeDomainList(task.expectedDomains ?? []).sort();
  }
}

function groupMemberSummary(group: PolicyConfig['appGroups'][number]) {
  const labels: string[] = [];
  let hasBrowsers = false;
  for (const app of Array.isArray(group.apps) ? group.apps : []) {
    const proc = normalizeProcessName(String(app || ''));
    if (!proc) continue;
    if (RECOGNIZED_BROWSERS.has(proc)) {
      hasBrowsers = true;
      continue;
    }
    if (!isFocusAppProcess(proc)) continue;
    const label = formatAppLabel(proc);
    if (label && !labels.includes(label)) labels.push(label);
  }
  return {
    text: labels.length > 5 ? labels.slice(0, 5).join('、') + ` 等 ${labels.length} 个应用` : labels.join('、'),
    hasApps: labels.length > 0,
    hasBrowsers,
  };
}

export function GoalExpectationForm({
  task,
  appGroups,
  onSave,
  onClose,
}: {
  task: FocusTask;
  appGroups: PolicyConfig['appGroups'];
  onSave: (patch: { expectedAppGroupId?: string; expectedDomains?: string[] }) => Promise<boolean>;
  onClose: () => void;
}) {
  const groups = Array.isArray(appGroups) ? appGroups : [];
  const formId = useId();
  const groupSelectId = formId + '-group';
  const domainInputId = formId + '-domain';
  const savedGroupId = typeof task.expectedAppGroupId === 'string' ? task.expectedAppGroupId.trim() : '';
  const savedGroupValid = !!savedGroupId
    && savedGroupId.length <= GOAL_EXPECTED_APP_GROUP_MAX_LENGTH
    && !/[\x00-\x1f\x7f]/.test(savedGroupId);
  const [groupValue, setGroupValue] = useState(savedGroupValid ? savedGroupId : '');
  const [domains, setDomains] = useState<string[]>(() => initialDomains(task));
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const retiredGroup = !!groupValue && !groups.some((group) => group && group.id === groupValue);
  const selectedGroup = groups.find((group) => group && group.id === groupValue);
  const members = selectedGroup ? groupMemberSummary(selectedGroup) : null;

  function removeDomain(domain: string) {
    setDomains((current) => current.filter((item) => item !== domain));
    setError('');
  }

  function addDomain() {
    if (saving) return;
    if (domains.length >= GOAL_EXPECTED_MAX_DOMAINS) {
      setError(domainLimitMessage());
      return;
    }
    const raw = input.trim();
    if (!raw) {
      setError('');
      return;
    }
    const parsed = parseDomainInput(raw);
    if (parsed.invalid || !parsed.values.length) {
      setError(INVALID_DOMAIN);
      return;
    }
    const next = [...new Set([...domains, ...parsed.values])].sort();
    if (next.length > GOAL_EXPECTED_MAX_DOMAINS) {
      setError(domainLimitMessage());
      return;
    }
    setDomains(next);
    setInput('');
    setError('');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    let nextDomains = domains;
    const raw = input.trim();
    if (raw) {
      if (domains.length >= GOAL_EXPECTED_MAX_DOMAINS) {
        setError(domainLimitMessage());
        return;
      }
      const parsed = parseDomainInput(raw);
      if (parsed.invalid || !parsed.values.length) {
        setError(INVALID_DOMAIN);
        return;
      }
      nextDomains = [...new Set([...domains, ...parsed.values])].sort();
      if (nextDomains.length > GOAL_EXPECTED_MAX_DOMAINS) {
        setError(domainLimitMessage());
        return;
      }
    }
    if (groupValue.length > GOAL_EXPECTED_APP_GROUP_MAX_LENGTH) {
      setError('预期应用组无效');
      return;
    }
    let cleanedDomains: string[] | undefined;
    try {
      cleanedDomains = cleanExpectedDomains(nextDomains);
    } catch {
      setError(nextDomains.length > GOAL_EXPECTED_MAX_DOMAINS ? domainLimitMessage() : INVALID_DOMAIN);
      return;
    }
    setError('');
    setSaving(true);
    try {
      const ok = await onSave({
        expectedAppGroupId: groupValue || undefined,
        expectedDomains: cleanedDomains,
      });
      if (ok) {
        setInput('');
        setDomains(nextDomains);
        onClose();
      } else {
        setError('保存失败，请重试');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败，请重试');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="gt-form gt-expect-form"
      data-tour="goal-expect-form"
      noValidate
      onSubmit={(event) => void submit(event)}
    >
      <div className="gt-expect-field">
        <label htmlFor={groupSelectId}>预期应用组</label>
        <select
          id={groupSelectId}
          name="expectedAppGroupId"
          value={groupValue}
          onChange={(event) => {
            setGroupValue(event.target.value);
            setError('');
          }}
        >
          <option value="">不设置</option>
          {groups.map((group) => (
            <option key={group.id} value={group.id}>
              {group.label || group.id}
            </option>
          ))}
          {retiredGroup && <option value={groupValue}>{groupValue}（已不存在）</option>}
        </select>
        {retiredGroup && <small className="gt-expect-warning">预期应用组已不存在</small>}
        {!groups.length && (
          <small className="gt-expect-hint">请先在「守护规则 → 应用分组」创建应用组</small>
        )}
        {selectedGroup && members && (
          members.hasApps ? (
            <small className="gt-expect-members">
              {'成员：' + members.text + (members.hasBrowsers ? '（浏览器仅按预期网站匹配）' : '')}
            </small>
          ) : (
            <small className="gt-expect-hint">
              {members.hasBrowsers ? '浏览器仅按预期网站匹配，不按应用放行' : '该应用组没有可用于预期判定的应用'}
            </small>
          )
        )}
      </div>

      <div className="gt-expect-field">
        <label htmlFor={domainInputId}>预期网站</label>
        {!!domains.length && (
          <ul className="gt-expect-chips" aria-label="已添加的预期网站">
            {domains.map((domain) => (
              <li className="gt-expect-chip" key={domain}>
                <span>{domain}</span>
                <button
                  type="button"
                  aria-label={'移除预期网站 ' + domain}
                  title={'移除 ' + domain}
                  onClick={() => removeDomain(domain)}
                >
                  <X size={12} />
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="gt-expect-add">
          <input
            id={domainInputId}
            name="expectedDomains"
            type="text"
            value={input}
            placeholder="如 mooc.example"
            maxLength={GOAL_EXPECTED_DOMAIN_MAX_LENGTH}
            onChange={(event) => {
              setInput(event.target.value);
              if (error) setError('');
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                addDomain();
              }
            }}
          />
          <button
            type="button"
            className="btn btn-sm"
            disabled={saving || domains.length >= GOAL_EXPECTED_MAX_DOMAINS}
            aria-label="添加预期网站"
            onClick={addDomain}
          >
            <Plus size={13} />添加
          </button>
        </div>
        {!!error && <small role="alert">{error}</small>}
      </div>

      <p className="gt-expect-note">
        专注时离开这些应用/网站超过约 {Math.round(FOCUS_OFF_TARGET_GRACE_MS / 1000)} 秒会自动暂停计时，回来继续；锁屏/休眠也会暂停，解锁后按当前窗口决定是否继续；两项都不设置则不校验。
      </p>

      <div className="gt-expect-actions">
        <button type="button" className="btn btn-sm" disabled={saving} onClick={onClose}>
          取消
        </button>
        <button
          type="submit"
          className="btn btn-primary btn-sm"
          data-tour="goal-expect-save"
          disabled={saving}
        >
          保存
        </button>
      </div>
    </form>
  );
}
