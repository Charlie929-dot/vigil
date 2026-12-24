# VIGIL Firefox 扩展

## 打包和提交

在项目根目录运行 `npm run pack:extension`。选择 `release/vigil-firefox-v<版本>.zip`，直接上传到 [Mozilla 开发者中心](https://addons.mozilla.org/developers/addon/submit/distribution)，不要再套一层目录。选择公开发布或自行分发。自行分发时取回签名 XPI，提供给用户安装。Chrome / Edge 的 ZIP 与桌面应用中的扩展目录使用另一份清单。

Firefox 版使用固定 ID `focus@vigil.local`，最低版本 142。后续版本保持 ID，仅在扩展内容变化时递增 extension/manifest.json 的三段式版本。桌面端独立使用 package.json 版本。两个包使用相同的原始 JS、HTML、CSS 和图标，脚本只替换 Firefox 的后台入口及 Gecko 声明。可运行 `npx web-ext lint -s release/vigil-firefox-v<版本>.zip` 检查。

## 桌面端随附的签名包

在「偏好设置 → 浏览器扩展 → Firefox」点击「复制 XPI 路径」。按 Ctrl+Shift+A，点击齿轮 → 从文件安装附加组件，粘贴路径并确认。已安装的用户直接连接令牌即可。

随附的 build/vigil-firefox-v2.6.0.xpi 为 Mozilla 签名原件，不要解压重打包。此版早于指定网站应急放行功能。发布包含该功能的新版本时需要递增版本并重新签名，更新随附文件及版本提示。临时测试可展开「开发测试」查看 ZIP。

## 安装和复核

1. 在 Firefox 地址栏打开 `about:debugging#/runtime/this-firefox`，选择临时载入附加组件，在文件名栏粘贴「偏好设置 → 浏览器扩展 → Firefox → 复制 ZIP 路径」得到的完整路径。桌面安装包随附临时加载用的 ZIP，开发环境请先运行 npm run pack:extension 再启动预览。关闭浏览器后临时安装失效。正式安装请在 VIGIL「偏好设置 → 浏览器扩展」选择 Firefox，打开管理页，从齿轮菜单选择签名 XPI。
2. 启动同版本 Windows 桌面端，完成引导并在上述设置页复制令牌。在扩展弹窗中粘贴并保存，允许访问网站。不要向审核人员发送个人令牌。审核人员可以从自己的桌面端生成测试令牌。
3. 将测试站点加入禁止域名并使规则生效。主页面应跳转到 VIGIL 提示，内嵌框架应被阻止，普通图片和脚本不受这组规则影响。临时放行后重试，撤销后再次检查。宵禁期间只接受明确允许跨宵禁的临时授权。
4. 扩展只向本机 127.0.0.1:47821 发送来源或主机名、浏览器标识和操作请求，声明 browsingActivity。详见[隐私政策](PRIVACY.md)。浏览器重启清除会话规则，持久规则保留。桌面端鉴权失败或策略无效时移除会话放行，断连时在下一次超过 10 秒宽限期的同步中移除。已连接的桌面端会重新下发仍有效的授权。

## 自动公开发布

1. 在 [Mozilla 开发者中心](https://addons.mozilla.org/developers/addon/api/key/) 为拥有此扩展的账户生成 API 凭证。把 JWT issuer 和 JWT secret 分别存入 GitHub Actions 的 WEB_EXT_API_KEY 和 WEB_EXT_API_SECRET。不要写入代码或日志。
2. 仅当扩展发生变化时，递增 [扩展清单](../extension/manifest.json) 的版本。Chrome、Edge 和 Firefox 共用此版本。运行 `npm run pack:extension`，检查 release 下的两个 ZIP。桌面版仍按原有版本发版。
3. 推送桌面 v* 标签并等待 Windows 发布成功后，会自动调用 Firefox AMO；只要扩展版本或内容有变化且凭证齐全，该流程会**直接公开提交 Mozilla 审核**，不经过额外的 publish 确认。也可以在 GitHub Actions → Firefox AMO 选择 main 手动运行，手动运行默认仅预演（lint 与计划输出），勾选 publish 才会公开提交。首次提交使用 [.github/firefox/listing.json](../.github/firefox/listing.json) 和仓库 Apache 2.0 许可证，沿用 focus@vigil.local。发布前确认 Mozilla 开发者协议和商店资料。
4. Mozilla 接收后工作流记录 amo-submitted-v<扩展版本> 标签。这个标签表示已提交，审核结果以开发者中心为准。版本未变且扩展未改时跳过。变更代码却沿用旧版本、版本倒退、凭证缺失或提交失败时，检查 Actions 日志。桌面发布不回滚。
5. 若提交成功但记录标签失败，请先在 Mozilla 核实版本，再仅重跑失败的记录任务。审核被拒后按意见修改并递增扩展版本。公开上架前，桌面端保留原签名包。商店上架后不会自动替换桌面安装包里的离线副本。
