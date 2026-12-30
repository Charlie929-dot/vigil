import { Check, CheckCircle2, Copy, FolderOpen, Globe } from 'lucide-react';
import { inTour } from '../../engine/tourFrame';
import { extensionPages } from '../../engine/extensionPages';
import { buildExtensionSetupPrompt } from '../../engine/setupGuides';
import type { DesktopRuntimeStatus } from '../../types';

interface SettingsExtensionTabProps {
  runtime: DesktopRuntimeStatus;
  page: (typeof extensionPages)[number];
  onSelectPage: (next: (typeof extensionPages)[number]) => void;
  launch: 'idle' | 'pending' | 'sent' | 'failed';
  launchStore: boolean;
  missing: boolean;
  onToggleMissing: (next: boolean) => void;
  simulatedPage: boolean;
  copiedKey: string;
  bridgeTokenPreview: string;
  onOpenPage: () => Promise<void>;
  onOpenStore: () => Promise<void>;
  onMarkCopied: (key: string, text: string) => Promise<void>;
  onOpenExtensionFolder: () => Promise<void>;
  onCopyToken: () => Promise<void>;
}

export function SettingsExtensionTab({
  runtime,
  page,
  onSelectPage,
  launch,
  launchStore,
  missing,
  onToggleMissing,
  simulatedPage,
  copiedKey,
  bridgeTokenPreview,
  onOpenPage,
  onOpenStore,
  onMarkCopied,
  onOpenExtensionFolder,
  onCopyToken,
}: SettingsExtensionTabProps) {
  return (
    <div className="drawer-stack extension-setup" data-tour="settings-extension">
      <div className="drawer-section">
        <div className="drawer-section-title">
          <Globe size={15} />
          <span>网页守护</span>
          <span className={`chip ${runtime.extensionConnected ? 'chip-emerald' : 'chip-brass'}`}>
            {runtime.extensionConnected ? '已连接 ✓' : '未连接'}
          </span>
        </div>
        <p className="lg-subtext" style={{ margin: '4px 0 0' }}>
          {runtime.extensionConnected
            ? '已有浏览器连接。添加其他浏览器时，请分别安装并保存令牌。'
            : '让浏览器执行网站规则。每个浏览器只需单独配置一次。'}
        </p>
        <button
          type="button"
          className="btn btn-sm"
          style={{ marginTop: 8 }}
          onClick={() =>
            void onMarkCopied(
              'ext-setup-prompt',
              buildExtensionSetupPrompt(runtime.extensionPath, Boolean(runtime.hasBridgeToken)),
            )
          } data-tool="command"
        >
          {copiedKey === 'ext-setup-prompt' ? <Check size={13} /> : <Copy size={13} />}
          {copiedKey === 'ext-setup-prompt' ? '已复制扩展安装提示词' : '复制扩展安装提示词'}
        </button>
      </div>

      <div className="drawer-section">
        <div className="drawer-section-title">
          <b>1</b> 选择浏览器
        </div>
        <div className="extension-options">
          {extensionPages.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={page === item}
              className={page === item ? 'pill-choice active' : 'pill-choice'}
              onClick={() => onSelectPage(item)} data-tool="command"
            >
              {item.name}
            </button>
          ))}
        </div>
      </div>

      <div className="drawer-section">
        <div className="drawer-section-title">
          <b>2</b> 安装到 {page.name}
        </div>
        {page.id === 'firefox' ? (
          <>
            <strong>VIGIL · Firefox 142+</strong>
            <p className="lg-subtext">
              VIGIL 扩展已在 Mozilla 附加组件商店公开发布。安装后由 Firefox 自动更新，无需手动加载文件。
            </p>
            <div className="extension-actions">
              <code>{page.store}</code>
              {(runtime.isDesktop || simulatedPage) && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={launch === 'pending'}
                  onClick={() => void onOpenStore()} data-tool="command"
                >
                  <Globe size={13} />
                  {inTour ? '模拟打开' : '打开'} Firefox 附加组件商店
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void onMarkCopied('firefox-store', page.store)} data-tool="command"
              >
                {copiedKey === 'firefox-store' ? <Check size={13} /> : <Copy size={13} />}
                {copiedKey === 'firefox-store' ? '已复制' : '复制商店链接'}
              </button>
            </div>
            <ol className="mini-steps">
              <li>打开上方 Firefox 附加组件商店链接，点击「添加到 Firefox」并确认权限。</li>
              <li>安装后由 Firefox 自动更新；已安装可跳过。</li>
              <li>在 Firefox 工具栏打开 VIGIL，按第 3 步保存桌面端令牌。</li>
            </ol>
            <details>
              <summary data-tool="command">开发测试 · 临时加载 ZIP</summary>
              <p className="lg-subtext">
                仅用于开发测试，重启 Firefox 后需要重新加载。{inTour && '（示例路径）'}
              </p>
              {runtime.firefoxZip ? (
                <>
                  <code className="path-chip">{runtime.firefoxZip}</code>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void onMarkCopied('zip', runtime.firefoxZip!)} data-tool="command"
                  >
                    <Copy size={13} />
                    {copiedKey === 'zip' ? '已复制' : '复制 ZIP 路径'}
                  </button>
                </>
              ) : (
                <p className="lg-subtext">请先从 VIGIL 发布包获取 Firefox 版 ZIP，不能使用 Chrome 的扩展目录。</p>
              )}
              <code className="path-chip">about:debugging#/runtime/this-firefox</code>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void onMarkCopied('debug', 'about:debugging#/runtime/this-firefox')} data-tool="command"
              >
                {copiedKey === 'debug' ? '已复制' : '复制临时加载地址'}
              </button>
              <p className="lg-subtext">
                将地址粘贴到 Firefox 地址栏，点击「临时载入附加组件」，选择上面的 ZIP，无需解压。
              </p>
            </details>
          </>
        ) : (
          <>
            <strong>
              {inTour
                ? '示例目录'
                : runtime.isDesktop || import.meta.env.DEV
                  ? '扩展目录 · 选择整个文件夹'
                  : '桌面端扩展目录示例'}
            </strong>
            <code className="path-chip">{runtime.extensionPath}</code>
            <div className="extension-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void onMarkCopied('ext-path', runtime.extensionPath)} data-tool="command"
              >
                {copiedKey === 'ext-path' ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                {copiedKey === 'ext-path' ? '已复制' : '复制路径'}
              </button>
              {runtime.isDesktop && !inTour && (
                <button type="button" className="btn btn-sm" onClick={() => void onOpenExtensionFolder()} data-tool="command">
                  <FolderOpen size={13} />
                  打开扩展目录
                </button>
              )}
            </div>
            <ol className="mini-steps">
              <li>复制下方管理页地址，粘贴到 {page.name} 地址栏并回车。</li>
              <li>开启「开发者模式」，点击「加载已解压的扩展程序」。</li>
              <li>粘贴上方目录路径，选择包含 manifest.json 的文件夹，确认列表中出现 VIGIL。</li>
            </ol>
          </>
        )}
        <div className="extension-actions">
          <code>{page.url}</code>
          <button type="button" className="btn btn-sm" onClick={() => void onMarkCopied(page.id, page.url)} data-tool="command">
            <Copy size={13} />
            {copiedKey === page.id ? '已复制' : '复制管理页地址'}
          </button>
          {(runtime.isDesktop || simulatedPage) &&
            (page.id === 'firefox' || runtime.extensionConnected || inTour) && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={launch === 'pending'}
                onClick={() => void onOpenPage()} data-tool="command"
              >
                <Globe size={13} />
                {inTour ? '模拟打开' : '打开'} {page.name} 扩展管理页
              </button>
            )}
        </div>
        {inTour && (
          <label className="lg-subtext">
            <input type="checkbox" checked={missing} onChange={(e) => onToggleMissing(e.target.checked)} data-tool="settings" />
            模拟未安装浏览器（演示不会启动本机程序）
          </label>
        )}
        {copiedKey === 'failed' && <p role="alert">无法复制，请选中上方路径或地址后按 Ctrl+C。</p>}
        <div role="status" className="lg-subtext" data-launch={launch}>
          {launch === 'pending' && '正在请求浏览器打开页面…'}
          {launch === 'failed' &&
            (launchStore || page.id === 'firefox' || inTour
              ? '未找到浏览器或启动失败，请确认已安装，再将上方地址粘贴到对应浏览器地址栏。'
              : '扩展未响应，请确认浏览器正在运行且扩展已连接，或复制地址手动打开。')}
          {launch === 'sent' &&
            (inTour
              ? '已模拟打开 ' + (launchStore ? page.store : page.url)
              : launchStore
                ? '已发送打开请求。若未跳转，请复制上方商店链接到 Firefox。'
                : '已发送打开请求。若未跳转，请复制地址到对应浏览器。')}
          {!runtime.isDesktop && !simulatedPage && '请复制地址到浏览器打开，连接令牌需从桌面端获取。'}
        </div>
      </div>

      <div className="drawer-section">
        <div className="drawer-section-title">
          <b>3</b> 连接桌面端
        </div>
        <p className="lg-subtext">
          {!runtime.isDesktop && '请先打开 VIGIL 桌面端，在同一设置页复制令牌。'}在 {page.name}{' '}
          工具栏打开 VIGIL，粘贴桌面端令牌并保存。请勿将令牌发给他人。
        </p>
        {runtime.isDesktop && (
          <div className="bridge-token-box">
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 12, fontWeight: 600 }}>扩展连接令牌</div>
              <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
                {bridgeTokenPreview || '尚未生成'}
              </div>
            </div>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void onCopyToken()} data-tool="command">
              {copiedKey === 'bridge-tok' ? <Check size={13} /> : <Copy size={13} />}
              {copiedKey === 'bridge-tok' ? '已复制' : '复制令牌'}
            </button>
          </div>
        )}

        <div>
          {inTour && (
            <button type="button" className="btn btn-sm" onClick={() => void onOpenExtensionFolder()} data-tool="command">
              {runtime.extensionConnected ? '模拟断开' : '模拟加载扩展并连接'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
