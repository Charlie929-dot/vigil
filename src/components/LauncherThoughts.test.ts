import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function source(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

describe('悬浮球思考交付契约', () => {
  it('主界面、悬浮球窗口与网页开发预览复用同一套气泡组件和状态', () => {
    const app = source('../App.tsx');
    expect(app).toContain("if (hashRoute === '#/launcher-thoughts') return <LauncherThoughts/>;");
    expect(app).toContain('useLauncherThoughts({');
    expect(app).toContain('thoughts={launcherThoughts}');
    expect(app).toContain('setThoughtVisited(true)');
    expect(app).toContain('setTimerThought(');
    expect(app).toContain('setTimerThought(null)');
    const workbench = source('./Workbench.tsx');
    expect(workbench).toContain('thoughts: p.thoughts');
    const desktop = source('./DevDesktopStage.tsx');
    expect(desktop).toContain('<LauncherThoughts below={thoughtBox.below} />');
    expect(desktop).toContain('dev-thoughts-host');
    expect(desktop).toContain("action.startsWith('thought:')");
    expect(desktop).toContain("type: 'inject-due-task'");
  });

  it('气泡支持快速跳转图标、尺寸上报、悬停暂停与减少动态效果', () => {
    const component = source('./LauncherThoughts.tsx');
    expect(component).toContain("window.vigilLauncher?.send('thought:' + thought.id)");
    expect(component).toContain('thought-jump');
    expect(component).toContain('className="thought-cloud"');
    expect(component).toContain('.thought-slot:not(.is-leaving), .thought-trail');
    expect(component).toContain('reportShape');
    expect(component).toContain('setThoughtsHover');
    expect(component).toContain('hoverThoughtQueue');
    expect(component).toContain('aria-label={`${bubble.text}，打开${thoughtActionLabel(bubble.action)}`}');
    const css = source('../styles/launcher.css');
    expect(css).toContain('.launcher-thoughts-surface.is-hidden');
    expect(css).toContain('@keyframes thought-rise');
    expect(css).toContain('@keyframes thought-leave');
    expect(css).toContain('prefers-reduced-motion');
  });

  it('主进程只转发白名单思考，且只在只剩悬浮球时显示独立气泡窗口', () => {
    const launcher = source('../../electron/launcher.ts');
    expect(launcher).toContain("ipcMain.on('launcher:thoughts-shape'");
    expect(launcher).toContain("ipcMain.on('launcher:thoughts-hover'");
    expect(launcher).toContain("load(win, '#/launcher-thoughts')");
    expect(launcher).toContain('ballOnly()');
    expect(launcher).toContain('thoughtNavigation(thought.action)');
    expect(launcher).toContain('clampThoughtShapeRects');
    const preload = source('../../electron/launcherPreload.ts');
    expect(preload).toContain("ipcRenderer.send('launcher:thoughts-shape', rects)");
    expect(preload).toContain("ipcRenderer.send('launcher:thoughts-hover', Boolean(hovered))");
    expect(source('../../electron/overlayWindow.ts')).toContain("'thoughts'");
  });

  it('功能探索与 Ctrl+K 能搜索到思考气泡指引和隐私降级说明', () => {
    const exploration = source('../engine/exploration.ts');
    expect(exploration).toContain("thoughts: '悬浮球思考气泡'");
    expect(exploration).toContain('隐私保护模式下改为通用摘要');
    expect(exploration).toContain("case 'thoughts':");
    expect(exploration).toContain("selector: '[data-tour=\"minimize-btn\"]'");
  });
});
