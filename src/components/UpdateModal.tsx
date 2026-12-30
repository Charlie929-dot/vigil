import { inTour } from '../engine/tourFrame';
import { useState } from 'react';
import {
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  FileText,
  Loader2,
  RotateCcw,
  X,
} from 'lucide-react';
import type { AppUpdateState } from '../types';
import type { useAppUpdate } from '../engine/useAppUpdate';
import { parseReleaseNotes, type ReleaseNoteInline } from '../engine/releaseNotes';
import { ModalLayer } from './ModalLayer';

export type UpdatesController = ReturnType<typeof useAppUpdate>;

export function formatUpdateBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isUpdateBusy(phase: AppUpdateState['phase']): boolean {
  return phase === 'checking' || phase === 'downloading' || phase === 'verifying' || phase === 'installing';
}

export function isUpdateActionable(phase: AppUpdateState['phase']): boolean {
  return phase === 'available' || phase === 'downloading' || phase === 'verifying' || phase === 'ready' || phase === 'installing';
}

export function installActionLabel(state: AppUpdateState, simulated: boolean): string {
  if (state.downgradeId) return simulated ? '模拟降级并重启' : '确认降级并重启';
  if (simulated) return '模拟安装并重启';
  if (state.isPortable) return '启动新版便携程序';
  return '立即覆盖更新并重启（免退出令）';
}

export function updateEntryLabel(state: AppUpdateState): string | undefined {
  if (!isUpdateActionable(state.phase)) return undefined;
  switch (state.phase) {
    case 'available':
      return state.latestVersion
        ? `${state.downgradeId ? '可降级' : '更新'} v${state.latestVersion}`
        : '有更新';
    case 'downloading':
      return `下载中 ${state.percent ?? 0}%`;
    case 'verifying':
      return '校验中…';
    case 'installing':
      return '安装中…';
    case 'ready':
      return state.latestVersion ? `待安装 v${state.latestVersion}` : '待安装';
    default:
      return undefined;
  }
}

export function updateEntryTitle(state: AppUpdateState): string {
  const version = state.latestVersion ? ` v${state.latestVersion}` : '';
  switch (state.phase) {
    case 'downloading':
      return `正在下载${version}（${state.percent ?? 0}%），点击查看进度`;
    case 'verifying':
      return `正在校验${version} 安装包，点击查看`;
    case 'ready':
      return `${version.trim() || '新版本'} 已校验通过，点击查看安装选项`;
    case 'installing':
      return `正在安装${version} 并准备重启，点击查看状态`;
    case 'available':
      return `发现${state.downgradeId ? '可降级的稳定版' : '新版本'}${version}，点击查看更新内容`;
    default:
      return '查看应用更新';
  }
}

function renderReleaseNoteSpans(spans: ReleaseNoteInline[], keyPrefix: string) {
  return spans.map((span, index) => {
    const key = `${keyPrefix}-${index}`;
    if (span.type === 'code') {
      return (
        <code key={key} className="update-notes-code">
          {span.text}
        </code>
      );
    }
    if (span.type === 'strong') {
      return <strong key={key}>{span.text}</strong>;
    }
    return <span key={key}>{span.text}</span>;
  });
}

export function UpdateNotesBody({ releaseNotes }: { releaseNotes?: string }) {
  const sections = parseReleaseNotes(releaseNotes);
  if (sections.length === 0) {
    return <div className="update-notes-body is-empty">本次更新未附带详细说明。</div>;
  }
  return (
    <div className="update-notes-body">
      {sections.map((section, sectionIndex) => (
        <section
          key={`section-${sectionIndex}-${section.title ?? 'body'}`}
          className={`update-notes-section is-${section.tone}`}
        >
          {section.title && (
            <div className="update-notes-section-title">
              <span className={`update-notes-badge is-${section.tone}`}>{section.title}</span>
            </div>
          )}
          {section.blocks.map((block, blockIndex) =>
            block.type === 'list' ? (
              <ul key={`list-${sectionIndex}-${blockIndex}`} className="update-notes-list">
                {block.items.map((item, itemIndex) => (
                  <li key={`item-${sectionIndex}-${blockIndex}-${itemIndex}`}>
                    {renderReleaseNoteSpans(item, `li-${sectionIndex}-${blockIndex}-${itemIndex}`)}
                  </li>
                ))}
              </ul>
            ) : (
              <p key={`p-${sectionIndex}-${blockIndex}`} className="update-notes-paragraph">
                {renderReleaseNoteSpans(block.spans, `p-${sectionIndex}-${blockIndex}`)}
              </p>
            ),
          )}
        </section>
      ))}
    </div>
  );
}

function UpdateNotesCard({
  title,
  meta,
  releaseNotes,
  tourId,
}: {
  title: string;
  meta?: string;
  releaseNotes?: string;
  tourId?: string;
}) {
  return (
    <div className="update-notes-card" data-tour={tourId}>
      <div className="update-notes-head">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
          <FileText size={14} />
          {title}
        </span>
        {meta && <span className="update-notes-file">{meta}</span>}
      </div>
      <UpdateNotesBody releaseNotes={releaseNotes} />
    </div>
  );
}

export function UpdateCompletedPanel({
  updates,
  onClose,
}: {
  updates: UpdatesController;
  onClose: () => void;
}) {
  const { updateState, handleDismissUpdateCompleted } = updates;
  const simulated = updates.simulated && inTour;
  const completed = updateState.justUpdated;
  if (!completed) return null;
  const { fromVersion, toVersion, releaseNotes, channel } = completed;
  return (
    <div className="update-panel update-completed" data-tour="update-completed">
      <div className="update-completed-banner" role="status">
        <CheckCircle2 size={16} />
        <span>
          {simulated
            ? `模拟更新完成，当前运行 v${updateState.currentVersion}`
            : `更新完成，当前运行 v${toVersion}`}
        </span>
      </div>
      {fromVersion && fromVersion !== toVersion && (
        <div className="update-completed-version">
          版本变化：v{fromVersion} → v{toVersion}
          {channel === 'nightly' ? ' · Nightly' : ''}
        </div>
      )}
      <UpdateNotesCard
        title={`本次更新内容 · v${toVersion}`}
        releaseNotes={releaseNotes}
      />
      <div className="update-actions-row">
        <button type="button" className="btn btn-primary btn-sm" data-tour="update-completed-close" onClick={onClose} data-tool="command">
          知道了
        </button>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => void handleDismissUpdateCompleted()} data-tool="command"
        >
          查看更新设置
        </button>
      </div>
    </div>
  );
}

export function UpdatePanel({
  updates,
  compact = false,
}: {
  updates: UpdatesController;
  compact?: boolean;
}) {
  const {
    updateState,
    browserDownloadNote,
    simulated: isolated,
    handleCheckUpdate,
    handleDownloadUpdate,
    handleCancelDownload,
    handleOpenBrowserDownload,
    handleInstallUpdate,
  } = updates;
  const simulated = isolated && inTour;
  const [confirmedId, setConfirmedId] = useState<string>();
  const { downgradeId } = updateState;
  const busy = isUpdateBusy(updateState.phase);
  const showNotesSection = isUpdateActionable(updateState.phase);
  const totalLabel = formatUpdateBytes(updateState.totalBytes);
  const resumeLabel = formatUpdateBytes(updateState.receivedBytes) || '0 B';
  const errorResumeLabel = formatUpdateBytes(updateState.receivedBytes);

  return (
    <div className={`update-panel${compact ? ' is-compact' : ''}`}>
      <div className="update-panel-meta">
        <span className="chip" style={{ padding: '2px 8px', fontSize: 11 }}>
          当前 v{updateState.currentVersion}
        </span>
        {updateState.phase === 'up_to_date' && (
          <span className="chip chip-emerald" style={{ padding: '2px 8px', fontSize: 11 }}>
            已是最新
          </span>
        )}
        {(updateState.phase === 'available' || updateState.phase === 'downloading' || updateState.phase === 'verifying') &&
          updateState.latestVersion && (
            <span className="chip chip-emerald" style={{ padding: '2px 8px', fontSize: 11 }}>
              {downgradeId ? '较旧稳定版' : '新版本'} v{updateState.latestVersion}
            </span>
          )}
        {updateState.phase === 'ready' && updateState.latestVersion && (
          <span className="chip chip-emerald" style={{ padding: '2px 8px', fontSize: 11 }}>
            待安装 v{updateState.latestVersion}
          </span>
        )}
        {simulated && (
          <span className="chip" style={{ padding: '2px 8px', fontSize: 11 }}>
            预览模拟
          </span>
        )}
      </div>

      <div className="update-panel-hint">
        {simulated
          ? '网页预览仅模拟检查、下载、校验与安装流程，不影响真实安装；模拟重启后会弹出更新完成窗口。'
          : '可直接在主界面或悬浮球完成查看更新内容、下载校验与安装重启，无需进入设置；安装并重新启动后会自动弹出更新完成窗口。'}
      </div>

      <label className="update-channel-row">
        <span>更新渠道</span>
        <select
          value={updateState.channel ?? 'stable'}
          disabled={busy}
          onChange={(event) => void handleCheckUpdate(event.target.value === 'nightly' ? 'nightly' : 'stable')} data-tool="settings"
        >
          <option value="stable" data-tool="command">稳定版</option>
          <option value="nightly" data-tool="command">Nightly</option>
        </select>
        {updateState.channel === 'nightly' && <small>此版本可能不稳定。</small>}
      </label>

      {downgradeId && (
        <div className="update-error-note">
          <span>从 v{updateState.currentVersion} 降级到稳定版 v{updateState.latestVersion} 可能导致数据不兼容或丢失，请先备份。</span>
          {updateState.phase === 'ready' && (
            <label>
              <input type="checkbox" checked={confirmedId === downgradeId}
                onChange={event => setConfirmedId(event.target.checked ? downgradeId : undefined)} data-tool="settings" />
              我已了解风险，同意降级到 v{updateState.latestVersion}
            </label>
          )}
        </div>
      )}

      {showNotesSection && (
        <UpdateNotesCard
          title={`更新内容${updateState.latestVersion ? ` · v${updateState.latestVersion}` : ''}`}
          meta={[updateState.assetName, totalLabel].filter(Boolean).join(' · ') || undefined}
          releaseNotes={updateState.releaseNotes}
          tourId="update-release-notes"
        />
      )}

      {(updateState.phase === 'downloading' || updateState.phase === 'verifying') && (() => {
        const sizeLabel = totalLabel
          ? `${formatUpdateBytes(updateState.receivedBytes) || '0 B'} / ${totalLabel}`
          : `已下载 ${formatUpdateBytes(updateState.receivedBytes) || '0 B'}`;
        const detailLabel = updateState.retrying
          ? `已保留 ${sizeLabel} · 等待重连…`
          : updateState.bytesPerSecond && updateState.bytesPerSecond > 0
            ? `${sizeLabel} · ${formatUpdateBytes(updateState.bytesPerSecond)}/s`
            : (updateState.receivedBytes ?? 0) > 0
              ? `${sizeLabel} · 等待数据…`
              : '正在建立连接…';
        return (
          <div className="update-progress">
            <div className="update-progress-head">
              <span>
                {updateState.phase === 'verifying'
                  ? '正在校验 SHA-256 哈希…'
                  : updateState.retrying
                    ? `连接中断，正在重试 (${updateState.retryAttempt ?? 1}/${updateState.maxRetries ?? 3})…`
                    : `正在下载 ${updateState.assetName || '安装包'}…`}
              </span>
              <span>{updateState.percent ?? 0}%</span>
            </div>
            <div className="update-progress-track">
              <div
                className="update-progress-fill"
                style={{ width: `${Math.max(0, Math.min(100, updateState.percent ?? 0))}%` }}
              />
            </div>
            {updateState.phase === 'downloading' && (
              <div className="update-progress-detail">{detailLabel}</div>
            )}
          </div>
        );
      })()}

      {updateState.phase === 'available' && (updateState.receivedBytes ?? 0) > 0 && (
        <div className="update-resume-note">
          已下载 {resumeLabel}
          {totalLabel ? ` / ${totalLabel}` : ''}（可继续下载）
        </div>
      )}

      {updateState.phase === 'ready' && updateState.verifiedSha256 && (
        <div className="update-verified-note">
          {simulated
            ? '模拟校验通过，可以体验安装。'
            : `✓ SHA-256 校验通过（${updateState.verifiedSha256.slice(0, 12)}…），点击下方按钮将自动替换并重启。`}
        </div>
      )}

      {updateState.phase === 'error' && updateState.error && (
        <div className="update-error-note" role="alert">
          <span>{updateState.error}</span>
          {errorResumeLabel && updateState.canRetryDownload && (
            <span className="update-error-resume">
              已保留 {errorResumeLabel} 进度，点击重试可继续下载。
            </span>
          )}
        </div>
      )}

      {browserDownloadNote && (
        <div className="update-browser-note">{browserDownloadNote}</div>
      )}

      <div className="update-actions-row">
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy}
          onClick={() => void handleCheckUpdate()} data-tool="command"
        >
          {updateState.phase === 'checking' ? <Loader2 size={14} className="spin" /> : <RotateCcw size={14} />}
          {updateState.phase === 'checking' ? '正在检查…' : '检查更新'}
        </button>

        {updateState.phase === 'available' && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            data-tour="update-download-btn"
            onClick={() => void handleDownloadUpdate()} data-tool="command"
          >
            <Download size={14} />
            {(updateState.receivedBytes ?? 0) > 0 ? `继续下载 v${updateState.latestVersion}` : `下载 v${updateState.latestVersion}`}
          </button>
        )}

        {updateState.phase === 'downloading' && (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void handleCancelDownload()} data-tool="command"
          >
            <X size={14} />
            取消下载
          </button>
        )}

        {updateState.phase === 'error' && updateState.canRetryDownload && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void handleDownloadUpdate()} data-tool="command"
          >
            <Download size={14} />
            {(updateState.receivedBytes ?? 0) > 0 ? '继续下载' : '重试下载'}
          </button>
        )}

        {(updateState.phase === 'available' || updateState.phase === 'downloading' || updateState.phase === 'error')
          && Boolean(updateState.releaseUrl || updateState.assetName) && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handleOpenBrowserDownload()} data-tool="command"
            >
              <ExternalLink size={14} />
              在浏览器中下载
            </button>
          )}

        {updateState.phase === 'ready' && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!!downgradeId && downgradeId !== confirmedId}
            data-tour="update-install-btn"
            onClick={() => void handleInstallUpdate(downgradeId ? confirmedId : undefined)} data-tool="command"
          >
            <CheckCircle2 size={14} />
            {installActionLabel(updateState, simulated)}
          </button>
        )}

        {updateState.phase === 'installing' && (
          <span className="update-installing-note">
            <Loader2 size={14} className="spin" />
            {simulated ? '正在模拟安装…' : '正在安全替换程序并重启…'}
          </span>
        )}
      </div>
    </div>
  );
}

export function UpdateModal({
  open,
  updates,
  onClose,
}: {
  open: boolean;
  updates: UpdatesController;
  onClose: () => void;
}) {
  if (!open) return null;
  const { updateState, handleDismissUpdateCompleted } = updates;
  const canClose = updateState.phase !== 'installing';
  const completed = updateState.justUpdated;
  const close = () => {
    if (completed) void handleDismissUpdateCompleted();
    onClose();
  };

  return (
    <ModalLayer onClose={close} canClose={canClose} label={completed ? '更新完成' : '应用版本与更新'}>
      <div className={`modal-card update-modal${completed ? ' is-completed' : ''}`} data-tour="update-modal">
        <div className="update-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div className="update-modal-icon" aria-hidden="true">
              {completed ? <CheckCircle2 size={18} /> : <ArrowUpCircle size={18} />}
            </div>
            <div>
              <h2 style={{ margin: 0, fontSize: 16 }}>{completed ? '更新完成' : '应用版本与更新'}</h2>
              <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginTop: 2 }}>
                {completed
                  ? `已更新到 v${completed.toVersion}`
                  : updateState.phase === 'ready' && updateState.latestVersion
                    ? `v${updateState.latestVersion} 已通过校验，可立即安装`
                    : updateState.phase === 'available' && updateState.latestVersion
                      ? `${updateState.downgradeId ? '可降级到稳定版' : '发现新版本'} v${updateState.latestVersion}`
                      : `当前版本 v${updateState.currentVersion}`}
              </div>
            </div>
          </div>
          {canClose && (
            <button type="button" className="icon-btn" aria-label="关闭更新窗口" onClick={close} data-tool="command">
              <X size={16} />
            </button>
          )}
        </div>
        <div className="update-modal-body">
          {completed ? (
            <UpdateCompletedPanel updates={updates} onClose={close} />
          ) : (
            <UpdatePanel updates={updates} />
          )}
        </div>
      </div>
    </ModalLayer>
  );
}
