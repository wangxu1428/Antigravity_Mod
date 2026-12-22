# Antigravity 中文工作台（Antigravity_Mod / agy-zh-workbench v2.0.0）

<!-- plugin-badges:start -->
v2.0.0 | Non-Commercial License | Antigravity 2.33+ (已适配 2.41.1) | Node.js >= 22.13 | Windows / macOS / Linux
<!-- plugin-badges:end -->

**零侵入、抗升级的 Antigravity 全功能中文工作台原生插件。**  
本仓库已由旧版 `app.asar` 魔改平台（AGM v2.1.x）全面升级为纯 Sidecar / 原生插件架构的 **Antigravity 中文工作台（`agy-zh-workbench` v2.0.0）**——不再修改任何客户端官方程序文件，客户端升级后无需重新解包打补丁。

> 如需查阅旧版 `app.asar` 补丁平台源码与文档，请切换至历史归档标签 `platform-v2.1.1`。

---

## 核心功能

- **深度中文化与实时翻译**：内置 2.1 万条深度界面汉化词库，支持思维链与侧边栏会话标题实时翻译（支持免费通道与自定义 AI API）。
- **工作台与效率增强**：上下文窗口占用圆环、Token 速度码表、双环额度与 7 天匀速监控、Git 分支栏、全量用量统计、SQLite 近期历史补全与会话分叉（Branch Session）。
- **11 套主题皮肤与阅读体验**：内置多套精致配色与排版优化、长粘贴折叠、Office 文档与本地 HTML 预览。
- **多账号与环境工具**：多账号切号、免 TUN 代理、SSH/WSL2 支持与 WebDAV 配置快照同步。
- **多模型协同（MCP）**：内置第三方子智能体（`external`）与供应商模型混编 MCP（`supplier_models`，支持并发盲评、自动冷却切备胎与联网工具）。

---

## 安装与卸载

前置要求：已安装 Antigravity 客户端，并具备 **Node.js >= 22.13**。

### 安装

```powershell
# Windows (PowerShell)
.\install.ps1
```

```bash
# macOS / Linux
sh ./install.sh
```

或直接使用 Node.js：

```bash
node scripts/install.mjs
```

安装完成后重启 Antigravity 即可生效。

### 卸载

```powershell
# Windows (PowerShell)
.\uninstall.ps1
```

```bash
# macOS / Linux
sh ./uninstall.sh
```

如需同时清理本地插件数据：

```bash
node scripts/uninstall.mjs --purge
```

---

## 本地校验

```bash
# 打包完整性自检
node -e "import('./lib/package.mjs').then(m => { const b = m.collectPackage('.'); console.log(b.id, b.version, b.files.length); })"

# 语法与核心桥接单测
node --test tests/native-scope-bridge.test.mjs tests/intent-taste.test.mjs
```

---

## 协议与免责声明

- 本项目原创部分采用 **[Non-Commercial Source-Available License（含 Anthropic 排除条款）](LICENSE)** 发布：免费供个人与非商业用途使用，严禁任何形式的商业使用、倒卖、收费整合包或抹除署名二改。
- 第三方开源组件与灵感致谢保留其原协议，详见 **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**。
- 本项目为非官方社区插件，与 Antigravity 官方无任何关联，不包含亦不分发任何官方二进制程序文件。
