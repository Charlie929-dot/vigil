import { buildExtensionSetupPrompt } from './setupGuides';

export const features = {
  goals: '今日小目标',
  timer: '专注计时',
  rules: '守护规则',
  guardian: '内部守护者',
  companion: '配对外部助手',
  sync: '同步今日目标',
  extension: '浏览器扩展',
  requests: '临时申请',
  review: '专注回顾',
};
export type Feature = keyof typeof features;
export const featureIds = Object.keys(features) as Feature[];
export const progressKey = 'vigil-exploration-v1';

export function readProgress(raw: string | null): Feature[] {
  try {
    const saved = JSON.parse(raw || '[]');
    return featureIds.filter(id => Array.isArray(saved) && saved.includes(id));
  } catch {
    return [];
  }
}

export function nextFeature(done: Feature[], after?: Feature) {
  const start = after ? featureIds.indexOf(after) + 1 : 0;
  return [...featureIds.slice(start), ...featureIds.slice(0, start)]
    .find(id => id !== after && !done.includes(id));
}

export const goalSyncPrompt = `请用已配对的 VIGIL 助手连接，把我确认的今日计划逐项写入「今日小目标」。还没有计划就先问我。不要写入学习计划。
使用 vigil_request 或已配置的 POST /api/companion。新增传 action=add_goal、id 和 name（1–80 字），保存回执里的 goalId。修改你自己创建的目标时传 action=rename_goal、新 id、原 goalId 和新 name。
每次操作生成唯一 id（4–80 位字母、数字、下划线或连字符），重试沿用原 id 和内容。accepted 仅表示已接收。不要读取我的清单、改动进度或在聊天中展示凭证。未配对或无权限时请提醒我去设置。`;

export interface GuideContext {
  localGuardian: boolean;
  canWrite: boolean;
  paired: boolean;
  extensionPath: string;
  hasBridgeToken?: boolean;
}

type Destination =
  | { page: 'today' | 'guardian' | 'rules' | 'review'; settings?: never }
  | { settings: 'guardian' | 'companion' | 'extension'; page?: never };

export function guideFor(id: Feature, ctx: GuideContext): Destination & {
  milestone: string;
  steps: readonly string[];
  prompt: string;
  action: string;
} {
  switch (id) {
    case 'goals': return {
      milestone: '添加一个目标',
      steps: [
        '在「今日专注」找到「今日小目标」，写下一件今天想推进的事，按回车添加。',
        '选中目标开始专注。事情太大时，点目标旁的拆分按钮，先做一个 5 分钟微步骤。',
        '点历史图标查看每次变动。恢复旧版本时，默认只改回文字，也可以完整恢复进度。',
      ],
      prompt: '请先问我今天最想推进的事和可用时间，帮我整理成最多 3 个具体的 VIGIL 今日小目标，每项不超过 80 字。给每项配一个 5 分钟内能开始的微步骤，分行列出，方便我自己添加。',
      action: '打开今日专注', page: 'today',
    } as const;
    case 'timer': return {
      milestone: '开始一次专注',
      steps: [
        '打开「今日专注」，选择这轮要做的目标，也可以直接计时。',
        '切到专注模式，按开始。中途需要离开时可以暂停，回来继续。',
        '一轮结束后休息片刻，再到「专注回顾」查看记录。',
      ],
      prompt: '请先问我任务、可用时间和精力状态，帮我安排 VIGIL 专注节奏。给出每轮专注、短休和长休的分钟数，以及第一轮具体要做什么。由我在应用里设置并开始计时。',
      action: '打开专注计时', page: 'today',
    } as const;
    case 'rules': return {
      milestone: '查看守护规则',
      steps: [
        '打开「守护规则」，查看哪些应用和网站受限，再核对可用时长和时段。',
        '想让助手帮忙调整时，在「外部助手」中为可信助手开启「规则协作」。',
        '把提示词发给助手，在规则页对照修改前后的差异，再决定是否同意。',
      ],
      prompt: '请帮我调整 VIGIL 守护规则。先问清我想限制的应用、网站和时间。已获规则协作权限时，用 vigil_request 的 rules 读取当前规则，说明最小改动和影响。等我同意后再用 propose_rules 提交 baseDigest、patch 和 reason，提醒我在 VIGIL 核对提案。没有权限就只给手动配置步骤。',
      action: '查看守护规则', page: 'rules',
    } as const;
    case 'guardian': return {
      milestone: '启用内部守护者',
      steps: [
        '打开「偏好设置 → 内部守护者」，选择本机模型或兼容的云端服务。',
        '核对服务地址、模型名称和每天可额外申请的分钟数。密钥只填在设置里。',
        '保存并启用。看到「内部守护者运行中」后，就可以配对外部助手。',
      ],
      prompt: '请帮我配置 VIGIL 内部守护者。先问我打算使用本机模型还是云端 API，再给出兼容的服务地址、模型名和验证步骤。确认支持聊天补全、JSON 输出和 usage.total_tokens。提醒我在 VIGIL 内填写密钥，不要索要或打印密钥。',
      action: '配置内部守护者', settings: 'guardian',
    } as const;
    case 'companion': return {
      milestone: '成功配对一个助手',
      steps: [
        '启用内部守护者后，在「偏好设置 → 外部助手」点「开启外部助手」。',
        '助手在另一台设备上时，先用下方提示词检查连接。在「端口与接入」选择「其他电脑或服务器」，保存 Tailscale Serve 地址。',
        '在「提示词接入」复制一次性接入提示词，3 分钟内发给助手。两边的 6 位数字一致再确认。',
      ],
      prompt: '请帮我准备连接 VIGIL 桌面端。先确认你和 VIGIL 是否在同一台电脑。若分开，请检查两端是否在同一 Tailscale 网络，指导我在 VIGIL 电脑上为外部助手专用端口配置 Tailscale Serve，核对 HTTPS 地址。不要用 Funnel 或公开端口。等我另发一次性接入提示词后再配对，不要向我索要长期凭证。',
      action: ctx.localGuardian ? '前往外部助手' : '先启用守护者',
      settings: ctx.localGuardian ? 'companion' : 'guardian',
    } as const;
    case 'sync': return {
      milestone: '收到助手写入的目标',
      steps: [
        '在「外部助手」中检查已配对助手的「写入今日小目标」开关。',
        '把下方提示词和今天的计划发给助手。助手能新增目标，也能改自己发来的标题。你临时添加的目标只留在应用里。',
        '到「今日小目标」点「查看变动」。恢复旧版本后，助手再修改这项时会先请你确认。',
      ],
      prompt: goalSyncPrompt,
      ...(ctx.localGuardian && ctx.canWrite
        ? { action: '查看今日小目标', page: 'today' } as const
        : { action: !ctx.localGuardian ? '先启用守护者' : ctx.paired ? '检查写入权限' : '先配对助手',
            settings: ctx.localGuardian ? 'companion' : 'guardian' } as const),
    };
    case 'extension': return {
      milestone: '连接浏览器扩展',
      steps: [
        '在 Chrome 或 Edge 的扩展管理页打开开发者模式，加载 VIGIL 扩展目录。',
        '到「偏好设置 → 浏览器扩展」复制令牌，自己粘贴到扩展弹窗并保存。',
        '回到设置确认已连接。如果提示词中有目录路径，请只发给可信助手。',
      ],
      prompt: buildExtensionSetupPrompt(ctx.extensionPath, ctx.hasBridgeToken),
      action: '设置浏览器扩展', settings: 'extension',
    } as const;
    case 'requests': return {
      milestone: '打开申请或对话页',
      steps: [
        '需要多用几分钟时，打开「申请与记录」。使用原有守护者时，进入「守护对话」。',
        '说明要用的应用或网站、所需时间和具体用途。只在确实需要时提交。',
        '在记录中查看获批时长。如果需要补充信息，沿用原申请回答。',
      ],
      prompt: '我需要向 VIGIL 申请临时使用受限应用或网站。请先问我具体对象、所需分钟数和用途，整理成一句准确的申请理由。不要编造用途或自动提交，等我确认后再代办。',
      action: ctx.localGuardian ? '打开申请与记录' : '前往守护页面', page: 'guardian',
    } as const;
    case 'review': return {
      milestone: '查看专注回顾',
      steps: [
        '打开「专注回顾」，查看已经完成的专注时长和轮次。',
        '回想哪一轮最顺利，哪一步最容易被打断。只把愿意分享的数字或感受发给助手。',
        '选一个明天能试的小调整，写进下一次的目标里。',
      ],
      prompt: '请带我做一个简短的专注回顾。先问我完成了几轮、专注了多久，以及最顺利和最容易分心的时刻。只根据我提供的信息，给出明天可以尝试的一个调整和一个 5 分钟起步动作。',
      action: '打开专注回顾', page: 'review',
    } as const;
  }
}
