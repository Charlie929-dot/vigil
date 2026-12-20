import { inTour } from '../engine/tourFrame';
import { useState, type Dispatch, type SetStateAction } from 'react';
import { Cloud, KeyRound, Monitor } from 'lucide-react';
import type { LocalGuardianConfig, LocalModelCandidate } from '../types';
import { LLM_PROVIDER_TEMPLATES } from '../engine/setupGuides';

const localUrl = 'http://127.0.0.1:11434/v1/chat/completions';
export const defaultGuardianConfig: LocalGuardianConfig = {
  enabled: false,
  url: localUrl,
  model: '',
  dailyMinutes: 30,
  backgroundService: false,
  companionEnabled: false,
  companionPort: 47829,
  windowEvidence: { enabled: false, url: localUrl, model: '' },
};

const providers = LLM_PROVIDER_TEMPLATES.filter((t) => ['deepseek', 'openai', 'openrouter'].includes(t.id));

export function describeGuardianProvider(url: string, inference?: 'local' | 'cloud'): string {
  const clean = url.trim();
  if (!clean) return '未配置接口';
  const matched = providers.find((t) => clean === t.baseUrl + '/chat/completions' || clean.startsWith(t.baseUrl));
  if (matched) return matched.label;
  try {
    const parsed = new URL(clean);
    return parsed.host || (inference === 'cloud' ? '自定义云端接口' : '本机接口');
  } catch {
    return clean;
  }
}

export function GuardianInference({
  config,
  setConfig,
  busy,
  probe,
}: {
  config: LocalGuardianConfig;
  setConfig: Dispatch<SetStateAction<LocalGuardianConfig>>;
  busy: boolean;
  probe?: () => Promise<LocalModelCandidate[]>;
}) {
  const [probing, setProbing] = useState(false);
  const [models, setModels] = useState<LocalModelCandidate[]>();
  const cloud = config.inference === 'cloud';
  const provider = providers.find(t => config.url === t.baseUrl + '/chat/completions');
  const evidence = config.windowEvidence;
  const legacyVision = evidence.enabled && !evidence.useApprovalModel;
  const disabledEvidence = defaultGuardianConfig.windowEvidence;
  const patch = (fields: Partial<LocalGuardianConfig>) => setConfig((prev) => ({ ...prev, ...fields }));
  const pick = (url: string, model: string) => {
    patch({
      url,
      model,
      ...(evidence.useApprovalModel && (config.url !== url || config.model !== model)
        ? { windowEvidence: disabledEvidence }
        : {}),
      ...(config.url !== url ? { cloudKey: inTour && cloud ? 'demo-only' : '', hasCloudKey: false } : {}),
    });
  };
  const select = (next: boolean) => {
    if (next === cloud) return;
    patch({
      inference: next ? 'cloud' : 'local',
      windowEvidence: disabledEvidence,
      url: next ? '' : localUrl,
      model: '',
      cloudKey: inTour && next ? 'demo-only' : '',
      hasCloudKey: false,
    });
  };
  async function detect() {
    if (!probe) return;
    setProbing(true);
    try {
      const list = await probe();
      setModels(list);
      if (!config.model && list[0]?.models.length) pick(list[0].url, list[0].models[0]);
    } catch {
      setModels([]);
    } finally {
      setProbing(false);
    }
  }
  return (
    <fieldset
      className="lg-form-grid"
      disabled={busy || probing}
      style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
    >
      <legend className="field-label" style={{ marginBottom: 8 }}>
        审核模型
      </legend>
      <div className="lg-mode-switcher">
        <button
          type="button"
          aria-pressed={!cloud}
          className={'lg-mode-btn' + (!cloud ? ' is-active' : '')}
          onClick={() => select(false)}
        >
          <Monitor size={15} />
          本机模型
        </button>
        <button
          type="button"
          aria-pressed={cloud}
          className={'lg-mode-btn' + (cloud ? ' is-active' : '')}
          onClick={() => select(true)}
        >
          <Cloud size={15} />
          云端 API
        </button>
      </div>
      {cloud ? (
        <>
          <div className="lg-field-hint">
            向指定服务发送应用、时长、理由、用量、规则和近期审批摘要。签发始终在本机。
          </div>
          <div className="lg-model-chips">
            {providers.map((t) => (
              <button
                type="button"
                key={t.id}
                aria-pressed={provider === t}
                className="lg-model-chip"
                onClick={() => pick(t.baseUrl + '/chat/completions', t.defaultModel)}
              >
                {t.label}
              </button>
            ))}
            <button type="button" className="lg-model-chip" aria-pressed={!provider} onClick={() => pick('', '')}>
              自定义接口
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="lg-probe-bar">
            <button type="button" className="btn btn-sm" disabled={!probe} onClick={detect}>
              {probing ? '正在检测本机模型…' : '检测本机模型'}
            </button>
            <span className="lg-field-hint">Ollama / LM Studio / llama.cpp</span>
          </div>
          {models && !models.length && (
            <span className="lg-field-hint">未检测到本机模型，可手动填写地址和模型名。</span>
          )}
          {models?.map((c) => (
            <div className="lg-model-chips" key={c.url}>
              {c.models.map((m) => (
                <button
                  type="button"
                  key={m}
                  className="lg-model-chip"
                  aria-pressed={config.url === c.url && config.model === m}
                  onClick={() => pick(c.url, m)}
                >
                  {c.provider} · {m}
                </button>
              ))}
            </div>
          ))}
        </>
      )}
      <label className="field-group">
        <span className="field-label">
          {cloud ? '云端接口地址（OpenAI 兼容）' : '本机模型地址 (127.0.0.1)'}
        </span>
        <input
          className="text-input mono"
          value={config.url}
          spellCheck={false}
          placeholder={cloud ? 'https://…/v1/chat/completions' : localUrl}
          onChange={(e) => pick(e.target.value, config.model)}
        />
      </label>
      {cloud && (
        <label className="field-group">
          <div className="brain-label-row">
            <span className="field-label">审批 API Key{inTour && '（只读示例）'}</span>
            {config.cloudKey ? (
              <span className="chip chip-brass" style={{ padding: '1px 8px', fontSize: 11 }}>
                将覆盖保存新 Key
              </span>
            ) : config.hasCloudKey ? (
              <span className="chip chip-emerald" style={{ padding: '1px 8px', fontSize: 11 }}>
                <KeyRound size={11} />
                已安全加密保存
              </span>
            ) : null}
          </div>
          <input
            className="text-input mono"
            readOnly={inTour}
            type="password"
            autoComplete="new-password"
            value={config.cloudKey ?? ''}
            placeholder={config.hasCloudKey ? '已安全保存，留空沿用当前 Key' : '只供内部 Guardian 使用'}
            onChange={(e) => patch({ cloudKey: e.target.value.trim() })}
          />
        </label>
      )}
      <div className="lg-two-col">
        <label className="field-group">
          <span className="field-label">模型名</span>
          <input
            className="text-input mono"
            value={config.model}
            placeholder={cloud ? '服务商提供的模型名' : '例如 qwen2.5:7b'}
            onChange={(e) => pick(config.url, e.target.value)}
          />
        </label>
        <label className="field-group">
          <span className="field-label">额外额度（分钟/天）</span>
          <input
            type="number"
            min={1}
            max={60}
            className="text-input mono"
            value={config.dailyMinutes}
            onChange={(e) =>
              patch({
                dailyMinutes: Math.max(1, Math.min(60, Number(e.target.value) || 1)),
              })
            }
          />
        </label>
      </div>
      <label className="lg-toggle-row is-compact">
        <div>
          <strong>允许附图审核</strong>
          <div className="lg-field-hint">
            {legacyVision
              ? '沿用已授权的本机视觉模型 ' + evidence.model + '。关闭后再开启即可改用当前审核模型。'
              : '需模型支持视觉。每次由你选择一个应用窗口，预览并确认后才' +
                (cloud ? '上传到以上云端接口。' : '发送到以上本机接口。')}
          </div>
        </div>
        <input
          type="checkbox"
          aria-label="允许附图审核"
          className="switch-input"
          checked={evidence.enabled}
          onChange={(e) =>
            patch({
              windowEvidence: e.target.checked
                ? { enabled: true, useApprovalModel: true, url: config.url, model: config.model }
                : disabledEvidence,
            })
          }
        />
      </label>
    </fieldset>
  );
}
