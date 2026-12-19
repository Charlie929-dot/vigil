# 双 Agent 数字家长

本地服务负责审批和签发。Muse 或申请页只负责收集申请、补充理由和查询。关闭申请页或断开 Muse 后，只要 VIGIL 后台和本机推理服务仍在运行，配对设备仍可用申请页或 HTTP 入口。完全退出 VIGIL 会停止随应用启动的服务。

## 启用和退出

先在原模式完成配对和受限应用设置。仅支持本机签名权威，不可与 external_pa 共用。停止服务后，在 Electron 用户数据目录的 `local-server` 下（独立服务使用 `VIGIL_DATA_DIR`，默认 `server/data`）新建 `guardian.json`，与 `state.json` 同级。独立服务请设 `VIGIL_HOST=127.0.0.1`。示例使用本机 OpenAI 兼容服务，模型名改为已安装的模型。

```json
{
  "enabled": true,
  "url": "http://127.0.0.1:11434/v1/chat/completions",
  "model": "qwen3:8b",
  "dailyMinutes": 20,
  "allowScreenshots": false
}
```

重启后检查 `GET /health` 的 `agentBrain.localGuardian`。首次启用会收回旧许可证，请先结束需要保留的会话。此后移除配置会阻止服务启动，避免意外降级。要主动退出，请将文件改为 `{"enabled":false}` 并重启。未启用的安装沿用原流程。配置、数据目录及密钥只允许受信的服务账户访问。不要给 Muse、模型或工具宿主文件读取权、管理员令牌、配对令牌或签名密钥。接口隔离无法防止同一系统账户下可任意读写数据目录的程序。每个目录只运行一个服务实例。

## 内置入口

进入「申请与审批记录」，从规则中选择受限应用。应用拦截会预填进程。可选 5、15、30 分钟或自定义 1–60 分钟。页面显示共享余额、申请时间、申请和获批时长、审批理由与异常状态。可刷新、查询本设备记录，或在首次提交后五分钟内补充一次理由。理由累计最多 200 个 Unicode 码点（含分隔换行）。签发原有单应用 temp1，不授予宵禁豁免。

配对设备通过 `POST /api/guardian` 提交结构化请求（下文三种格式），另可传 `{"action":"overview"}` 查看额度和记录。客户端断开后后台继续审批。超时请先刷新，重发使用同一编号。仅本地 Guardian 模式禁用 /api/chat、聊天设置及聊天模型，旧 apiChat 配置不生效。原模式和历史消息保留。

## Muse 与其他 Companion

在配置中加上独立的 `companionToken`，使用至少 32 个字符的随机值，例如用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` 生成。重启服务。为 Muse 的 stdio MCP 进程 `node server/mcp.mjs` 单独设置 `VIGIL_COMPANION_TOKEN` 和 `VIGIL_SERVER_URL=http://127.0.0.1:47820`。只暴露 `vigil_request`。也可使用相同令牌通过 Bearer 认证调用 `POST /api/companion`。三种请求格式如下。

```json
{"action":"submit","id":"muse-001","app":"steam","minutes":5,"reason":"查资料"}
{"action":"supplement","id":"muse-001","reason":"需要查课程页面"}
{"action":"query","id":"muse-001"}
```

编号使用 4–80 位英文字母、数字、下划线或连字符。设备和 Companion 各自按编号去重，重发返回原结果。审批记录保存在本地 state.json。result 包含 id、decision、minutes、reason。审批中可见 pending，最终为 approved、partial、denied 或 need_info。其他管理授权、提案应用、已签令牌导入、Relay WS/TCP 和规则改写入口均关闭。保留紧急等待及恢复流程。

## 用量、模型与隐私

- 每次申请 1–60 分钟。dailyMinutes 是所有入口共享的每日额外授权上限（1–60），按签发分钟扣减，到期未用不退。审批读取已验签规则、设备心跳累计用量、活跃应用匹配数和最近六次审批。签发前复核日期、规则摘要、目标、有效期及余额。审批途中服务重启则拒绝未完成申请。
- 每次重新构建规则和证据，不传完整对话、设备令牌或签名材料。模型必须在 12 秒内返回正常结束的单条 JSON 答复，包含 decision、minutes、reason，接口需报告 usage.total_tokens。总预算 4096，输出最多 256。发送前按 UTF-8 字节估计，另预留消息开销和图片额度，超限拒绝，不截规则。不同模型分词和视觉开销不同，请在本机推理服务也设置 4096 上下文并关闭自动截断。缺少用量报告、超限或格式错误均不签发。
- 默认不截图、不读取图片。需要附图时，启用 allowScreenshots，选用可信本机视觉模型，并由用户手工将已脱敏截图保存到数据目录的 `guardian-申请编号.png`（例如 `guardian-muse-001.png`），再提交或补充。仅支持不超过 512×512、512000 字节的 PNG。处理完手动删除。图片只发给指定的 127.0.0.1 推理端口，不随聊天请求发送。请确认本机模型服务没有云端转发。聊天与图片文字都按不可信证据处理。
