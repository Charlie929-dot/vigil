# VIGIL Firefox 扩展

## 打包和提交

在项目根目录运行 `npm run pack:extension`。选择 `release/vigil-firefox-v<版本>.zip`，直接上传到 [Mozilla 开发者中心](https://addons.mozilla.org/developers/addon/submit/distribution)，不要再套一层目录。选择公开发布或自行分发。自行分发时取回签名 XPI，提供给用户安装。Chrome / Edge 的 ZIP 与桌面应用中的扩展目录使用另一份清单。

Firefox 版使用固定 ID `focus@vigil.local`，最低版本 142。后续版本保持 ID，并同步递增 package.json 和 extension/manifest.json 中的版本。两个包使用相同的原始 JS、HTML、CSS 和图标，脚本只替换 Firefox 的后台入口及 Gecko 声明。可运行 `npx web-ext lint -s release/vigil-firefox-v<版本>.zip` 检查。

## 安装和复核

1. 在 Firefox 地址栏打开 `about:debugging#/runtime/this-firefox`，选择临时载入附加组件，指定 Firefox ZIP。关闭浏览器后临时安装失效。正式安装请在 VIGIL「偏好设置 → 浏览器扩展」选择 Firefox，打开管理页，从齿轮菜单选择签名 XPI。
2. 启动同版本 Windows 桌面端，完成引导并在上述设置页复制令牌。在扩展弹窗中粘贴并保存，允许访问网站。不要向审核人员发送个人令牌。审核人员可以从自己的桌面端生成测试令牌。
3. 将测试站点加入禁止域名并使规则生效。主页面应跳转到 VIGIL 提示，内嵌框架应被阻止，普通图片和脚本不受这组规则影响。临时放行后重试，撤销后再次检查。宵禁期间只接受明确允许跨宵禁的临时授权。
4. 扩展只向本机 127.0.0.1:47821 发送来源或主机名、浏览器标识和操作请求，声明 browsingActivity。详见[隐私政策](PRIVACY.md)。浏览器重启清除会话规则，持久规则保留。桌面端鉴权失败或策略无效时移除会话放行，断连时在下一次超过 10 秒宽限期的同步中移除。已连接的桌面端会重新下发仍有效的授权。
