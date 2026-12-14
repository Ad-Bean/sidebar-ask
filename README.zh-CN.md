# Sidebar Ask

<p align="center">
  <img src="icons/icon128.png" width="96" alt="Sidebar Ask icon">
</p>

<p align="center">
  极简 DeepSeek 侧边栏。选中任意文字右键，内容直接落进输入框，按 Enter 即发。
  <br>
  <sub><a href="README.md">English</a></sub>
</p>

---

## 安装

需要 Edge / Chrome **116+**。

1. 从 [Releases](../../releases) 下载 `sidebar-ask-v*.zip` 并解压
2. 打开 `edge://extensions/`（Chrome 用 `chrome://extensions/`）
3. 打开「开发人员模式」
4. 点「加载解压缩的扩展」，选择解压出的目录 —— 里面能直接看到 `manifest.json`
5. 建议把图标固定到工具栏

首次使用可能需要在侧边栏内登录一次，见[注意事项](#注意事项)。

## 用法

| 操作 | 结果 |
|---|---|
| 点工具栏图标 | 开关侧边栏 |
| 选中文字 → 右键 →「问 DeepSeek：「…」」 | 文字写入输入框，已聚焦，光标在末尾 |
| 输入框已有草稿 | **追加**，不覆盖 |
| 右键 →「把整页 HTML 发给 DeepSeek」 | 页面清洗后的 HTML 作为 `.html` 文件附加 |
| 右键 →「点选要发送的元素」→ 点页面上任意元素 | 该元素的 HTML、CSS 选择器、尺寸与关键样式一起附加 |
| 右键 →「打开侧边栏」 | 仅打开，不带任何内容 |

四项全在一级菜单，没有子菜单。

不会替你发送 —— 发送消耗额度且不可撤回，留给你按 Enter。

抓 HTML 是为了查清页面为什么这样表现：哪个脚本插了广告、哪条选择器把块藏了、
写油猴脚本前组件的结构长什么样。文字和文件都只是放进输入框，发不发由你决定。

**点选元素**用于只针对一处，而不是整页。悬停出框、点击确定、`Esc` 取消。文件里除了
该元素的 HTML，还有一小段头部：选择器、尺寸与位置，以及通常能解释「这块为什么长这样」
的样式（`position`、`display`、`z-index`、`overflow`）。模型靠这段才能谈「这一个框」，
而不是泛泛地谈整页。

## 注意事项

- **需要登录一次。** 浏览器对扩展页内嵌的第三方站点做存储分区，普通标签页里的登录态可能带不过来。
- **为内嵌而移除响应头。** `chat.deepseek.com` 发送 `frame-ancestors 'none'`，因此 `rules.json` 会移除其子框架响应里的 `X-Frame-Options` 与 CSP。规则限定为本扩展自身的 ID，别的页面嵌入 DeepSeek 不受影响。
- **HTML 是清洗过的，不是原样。** 内联脚本正文、`data:` 载荷、注释、SVG 图形数据都会被剥掉；`<script src>` 保留作为线索；文件上限 2 MB，超了会先分级裁剪。
- **点选选不到 iframe 里的元素。** 只能选顶层文档 —— 跨域框架需要另做注入，而多数广告位恰恰是 iframe。
- **未登录时文字最多等待 2 分钟** —— 登录页没有输入框，登录完成后才会落进输入框。
- **不注入任何样式**去改造站点，只有点选激活时那一圈高亮框。
- **站点拒绝内嵌时**，面板会提供独立窗口，以顶层页面的方式加载。

## 隐私

不收集、不上传、不统计任何数据，扩展自身不发起网络请求。详见 [PRIVACY.zh-CN.md](PRIVACY.zh-CN.md)。

## 开发

```bash
python tools/validate.py  # 校验清单、语言包、key 引用、JS 语法
python tools/package.py   # 生成 dist/sidebar-ask-v<version>.zip
```

改完代码后在扩展管理页点「刷新」生效。

> **不要删掉 `manifest.json` 里的 `key` 字段。** 它把扩展 ID 固定为
> `mmcfeeiniomkadholndcenjijnjejcej`，不再随安装路径变化 —— 多台机器安装时需要它，
> 将来上架商店也能沿用同一个 ID。`rules.json` 的规则正是按这个 ID 限定作用域的，
> 换掉 key 会导致内嵌失效。

改完代码后在扩展管理页点「刷新」生效。

## 许可

[MIT](LICENSE)

---

本项目与 DeepSeek 官方无关。「DeepSeek」为其权利人的商标，此处仅用于说明本工具的适用对象。
