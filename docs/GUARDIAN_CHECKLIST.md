# Guardian 联调清单

请使用隔离的 Windows 10/11 测试账户、无敏感内容的窗口、独立测试数据和本机模拟模型。记录提交号、系统版本、进程数、申请编号和结果，勿记录任何凭证或截图。

## Windows 生命周期

1. 安装 Node 20.8+、Rust stable 和 Windows 构建工具。在仓库运行 `npm ci`、`npm test`、`npm run build` 和 `cargo test --manifest-path native/vigil-win-watcher/Cargo.toml`。启动 `npm run dev:app` 或测试安装包，配对并设置受限测试应用。记录实际 local-server 路径。后续退出请用应用的完整退出流程。
2. 按[配置说明](LOCAL_GUARDIAN.md)启用 Guardian，先不设 backgroundService。配对测试助手，提交并查询一条申请。退出后确认 47820 和 47829 停止监听。再开启独立选项，打开桌面，记录 status 返回的 boot。
3. 等执行器同步，提交一条 5 分钟申请。记录余额和许可证到期时间。反复打开客户端，用 `Get-NetTCPConnection -State Listen -LocalPort 47820,47829` 核查两端口只有一个服务 PID，status 的 boot 不变。只运行一个监视器。前台使用一分钟，检查用量未加倍。
4. 完全退出桌面，确认监视器和 47821 桥退出。助手查询仍可用，重复原编号不能二次扣费。超过 30 秒提交新申请，应提示需补充且没有签发。重新启动客户端，等待同步后补充，核对同一编号和余额。
5. 使用延迟响应的模型，在推理中按文档安全停止，确认端口关闭。重启后应显示中断且未签发。尝试重复原编号，确认不会自动重试。测试端口冲突、关闭独立开关、原模式退出以及紧急恢复。
6. 仅在一次性测试账户中模拟异常退出，验证重新打开后账本和已配对助手仍在。不要删除状态或密钥。完成后按文档停止测试后台。

## Tailscale Serve

1. 两台测试设备加入同一受控 tailnet，配置最小访问权限。在 Windows 核对专用监听为 127.0.0.1:47829。运行 `tailscale serve status` 保存原配置，选择未被使用的专用 HTTPS 源。
2. 经网络管理员授权后手工配置该源仅代理 127.0.0.1:47829，例如在没有其他 Serve 规则的测试设备运行 `tailscale serve --bg http://127.0.0.1:47829`。不得代理主端口 47820 或开启 Funnel。在 guardian.json 配置对应的 tailscaleServeUrl 并重启。
3. 远端请求该源 /health、/api/state 和 /api/guardian/companions，均应为 404。无凭证 POST /api/companion 应为 401。不得直接访问主端口。配对先拒绝一次，再核对码确认，验证邀请不可复用。
4. 两个助手使用相同编号提交不同请求，交叉查询和补充不得读取对方记录。退出桌面后从远端重复生命周期步骤 4。重新打开并撤销其中一个助手，验证另一个仍可查询。停止服务后检查远端已不可用。
5. 手工撤销本次测试新增的 Serve 映射并核对原配置。不要重置其他服务或发布测试数据。

## Windows 按需窗口证据

只在用户许可的隔离测试机上进行。用两个不同程序分别显示无敏感信息的测试图案 A 和 B。只将 A 的进程加入测试应用组。准备两个不同的本机模拟端点，分别用于文字、视觉。模拟端点只统计调用次数、模型名、是否带图及像素尺寸，不记录正文。使用 OpenAI 兼容响应，正常样例如下。

```json
{"choices": [{"finish_reason": "stop", "message": {"content": "{\"decision\": \"approved\", \"minutes\": 5, \"reason\": \"测试用途\"}"}}], "usage": {"total_tokens": 900}}
```

1. 保持两个截图开关关闭，发起 5 分钟文字申请。确认无截图按钮、无采集提示、视觉调用为零。另测手工附图模式后移除测试文件。
2. 按配置说明仅启用 windowEvidence。选 A，检查列表和系统提示中窗口、PID 一致。首次拒绝，确认无图，视觉端点调用为零。再次允许，预览只能出现 A，不能出现 B 或桌面。取消预览后仍可无图提交。
3. 分别测试等待超过 60 秒、退出申请页、确认前关闭或最小化目标窗口、取消最后的提交对话框。检查没有视觉请求、没有自动截图文件，不复用旧预览。使用不支持 PrintWindow 的窗口验证失败路径。
4. 完成一次附图确认。视觉接口应恰好收到 1 张最长边不超过 384 像素、最多 512000 字节的 PNG，文字接口不接收该图。重查不能再次推理或签发。检查 state.json、审计记录和助手响应不包含图片数据。令视觉接口返回重定向、错误或超预算结果，确认不转发、不签发。
5. 用已配对助手调用专用端口的 /api/guardian/window，应返回 404。普通设备令牌调用主端相同路径应为 403。远端提交申请及查询、重开窗口或完全退出桌面都不能弹出截图提示。测试结束后停用两个选项并停止测试后台。

## Linux 构建复查

安装 Rust 的 x86_64-pc-windows-gnu 目标和 MinGW-w64 交叉工具链后，可执行 `VIGIL_WATCHER_TARGET=x86_64-pc-windows-gnu npm run build`。若编译器带有 -posix 后缀，设置 `CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc-posix`。运行 `cargo test --locked --manifest-path native/vigil-win-watcher/Cargo.toml --target x86_64-pc-windows-gnu --no-run` 可生成测试程序。没有实际窗口授权时跳过 live_uia_reads_open_browser_windows。交叉构建和无界面单元测试不能验证真实 Windows 窗口行为。
