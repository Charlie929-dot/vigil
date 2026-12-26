# VIGIL Firefox 扩展

公开发布地址：[Mozilla 附加组件商店](https://addons.mozilla.org/firefox/addon/f66c8835570e48b1aee4/)。Firefox 142+ 用户打开商店页面，点击「添加到 Firefox」并确认权限即可安装；后续更新由 Mozilla 审核后自动分发，无需手动下载 XPI。

## 打包和提交

在项目根目录运行 `npm run pack:extension`。选择 `release/vigil-firefox-v<版本>.zip`，直接上传到 [Mozilla 开发者中心](https://addons.mozilla.org/developers/addon/submit/distribution)，不要再套一层目录。选择公开发布或自行分发。自行分发时从开发者中心取回签名 XPI。Chrome / Edge 的 ZIP 与桌面应用中的扩展目录使用另一份清单。

Firefox 版使用固定 ID `{381037eb-aa08-455e-be5e-af2e733170a8}`（UUID，避免与 AMO 已有附加组件冲突），最低版本 142。后续版本保持 ID，仅在扩展内容发生变化时递增 extension/manifest.json 的三段式版本。桌面端独立使用 package.json 版本。两个包使用相同的原始 JS、HTML、CSS 和图标，脚本只替换 Firefox 的后台入口及 Gecko 声明。可运行 `npx web-ext lint -s release/vigil-firefox-v<版本>.zip` 检查。

## 桌面端安装与临时加载 ZIP

在「偏好设置 → 浏览器扩展 → Firefox」提供「打开 Firefox 附加组件商店」（桌面端调用本机 Firefox 打开商店页）、「复制商店链接」和「打开 Firefox 扩展管理页」。安装商店版本后，Firefox 会自动更新，桌面端不需要随附 XPI 文件。

「开发测试 · 临时加载 ZIP」仅用于开发测试。桌面端检测到 `build/vigil-firefox.zip` 时显示该路径和「复制 ZIP 路径」按钮；未包含时提示先从 VIGIL 发布包获取 Firefox 版 ZIP。在 Firefox 地址栏打开 `about:debugging#/runtime/this-firefox`，点击「临时载入附加组件」，在文件名栏粘贴得到完整路径并确认；关闭浏览器后临时安装失效。

## 安装和复核

1. 正式安装：在 VIGIL「偏好设置 → 浏览器扩展」选择 Firefox，点击「打开 Firefox 附加组件商店」（或复制商店链接到 Firefox 142+），点击「添加到 Firefox」并确认权限。已安装的用户直接连接令牌即可。仅在开发测试时使用临时加载：在 Firefox 地址栏打开 `about:debugging#/runtime/this-firefox`，点击「临时载入附加组件」，粘贴「偏好设置 → 浏览器扩展 → Firefox → 开发测试 · 临时加载 ZIP → 复制 ZIP 路径」得到的完整路径。发布包随附临时加载用的 `build/vigil-firefox.zip`，开发环境请先运行 `npm run pack:extension` 再启动预览。
2. 启动同版本 Windows 桌面端，完成引导并在上述设置页复制令牌。在扩展弹窗中粘贴并保存，允许访问网站。不要向审核人员发送个人令牌。审核人员可以从自己的桌面端生成测试令牌。
3. 将测试站点加入禁止域名并使规则生效。主页面应跳转到 VIGIL 提示，内嵌框架应被阻止，普通图片和脚本不受这组规则影响。临时放行后重试，撤销后再次检查。宵禁期间只接受明确允许跨宵禁的临时授权。
4. 扩展只向本机 127.0.0.1:47821 发送来源或主机名、浏览器标识和操作请求，声明 browsingActivity。详见[隐私政策](PRIVACY.md)。浏览器重启清除会话规则，持久规则保留。桌面端鉴权失败或策略无效时移除会话放行，断连时在下一次超过 10 秒宽限期的同步中移除。已连接的桌面端会重新下发仍有效的授权。

## 自动公开发布

1. 在 [Mozilla 开发者中心](https://addons.mozilla.org/developers/addon/api/key/) 为拥有此扩展的账户生成 API 凭证。把 JWT issuer 和 JWT secret 分别存入 GitHub Actions 的 WEB_EXT_API_KEY 和 WEB_EXT_API_SECRET。不要写入代码或日志。
2. 仅当扩展发生变化时，递增 [扩展清单](../extension/manifest.json) 的版本。Chrome、Edge 和 Firefox 共用此版本。运行 `npm run pack:extension`，检查 release 下的两个 ZIP。桌面版仍按原有版本发版。
3. 推送桌面 v* 标签并等待 Windows 发布成功后，会自动调用 Firefox AMO；只要扩展版本或内容有变化且凭证齐全，该流程会**直接公开提交 Mozilla 审核**，不经过额外的 publish 确认。也可以在 GitHub Actions → Firefox AMO 选择 main 手动运行，手动运行默认仅预演（lint 与计划输出），勾选 publish 才会公开提交。首次提交使用 [.github/firefox/listing.json](../.github/firefox/listing.json) 和仓库 Apache 2.0 许可证，沿用固定 UUID `{381037eb-aa08-455e-be5e-af2e733170a8}`。发布前确认 Mozilla 开发者协议和商店资料。
4. Mozilla 接收后工作流记录 amo-submitted-v<扩展版本> 标签。这个标签表示已提交，审核结果以开发者中心为准。版本未变且扩展未改时跳过。变更代码却沿用旧版本、版本倒退、凭证缺失或提交失败时，检查 Actions 日志。桌面发布不回滚。
5. 若提交成功但记录标签失败，请先在 Mozilla 核实版本，再仅重跑失败的记录任务。审核被拒后按意见修改并递增扩展版本。正式安装使用的版本由 Mozilla 附加组件商店分发，桌面端不随附签名 XPI。
