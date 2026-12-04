# 科研项目工作台（Antigravity Research Projects）

面向科研与知识工作者的 Google Antigravity 全宽项目管理工作台插件。安装并启用后，可在桌面端左侧栏底部 **Plugins → 科研项目** 一键打开全宽工作台（亦可在对话右侧栏通过 `+` 打开，或让 Agent 调用 `open_research_projects` 工具进入）。

## 核心功能

1. **自动只读导入原生 Antigravity Projects**
   - 自动扫描 `~/.gemini/config/projects/*.json`（兼容普通目录与 Git 仓库目录，自动过滤系统/插件占位项目）及 `~/.gemini/antigravity/conversation_summaries.db` 中的历史对话。
   - 对原生 Antigravity 配置与历史数据库保持严格只读，项目阶段、置顶、自定义名称与额外目录等元数据独立保存在插件数据目录（`RESEARCH_PROJECTS_DATA_DIR`）。

2. **科研阶段看板与多维筛选**
   - 内置科研全周期阶段标签：**构思（ideation）**、**数据分析（analysis）**、**撰稿（writing）**、**投稿返修（revision）**、**已归档（archived）**。
   - 支持按阶段筛选、关键词搜索、置顶管理与新建自定义科研项目。

3. **多目录 Outputs 聚合与高保真离线预览抽屉**
   - 自动聚合项目主目录、额外绑定参考目录以及关联对话产物目录中的常用科研文档（`.docx` / `.xlsx` / `.xls` / `.csv` / `.pptx` / `.pdf` / `.md` / 图片 / 代码文本）。
   - 前端打包为单文件离线 HTML（`dist/app.html`），严格兼容 MCP Apps 最严默认 CSP（`default-src 'none'`，零外链、零 CDN），可在工作台右侧抽屉中直接离线预览表格、文档、幻灯片大纲与 Markdown。

4. **与 Sidecar Studio 深度联动**
   - 任意产出文档均支持一键复制标准预览胶囊：
     `[在 Sidecar Studio 中打开 <文件名>](sidecar://antigravity-sidecar-studio/studio/?file=<URL编码绝对路径>)`
   - 支持从文档直接发起聚焦该文档的新对话、向当前对话发送联动上下文，或在校验路径归属后调用本机默认应用 / Finder 打开。

5. **Instructions / Memory / Context / Scheduled 统一管理**
   - **Instructions**：可视化编辑与原子保存项目根目录 `AGENTS.md`。
   - **Memory**：管理项目 `.agents/research-memory.md` 中的结构化科研记忆条目或原文。
   - **Context**：为项目增删额外本地参考目录（原生绑定目录只读保护）。
   - **Scheduled**：展示与当前项目关联的定时自动化任务。

## 可选桥接 Sidecar 说明（科研项目对话桥接）

插件内置可选后台服务 [`sidecars/bridge`](sidecars/bridge/sidecar.json)（`sidecars/bridge/bridge.mjs`）：

- **作用**：仅监听本机回环地址（`127.0.0.1`）并使用临时 Bearer Token 鉴权，为工作台提供「在指定原生项目中新建并管理对话」（`rp_create_conversation`）的能力。
- **按需启用**：在 Antigravity 插件详情中开启 **科研项目对话桥接** Sidecar 即可启用工作台内直连新建对话；若暂不开启，其余全部功能（原生项目同步、阶段管理、Outputs 聚合与离线预览、`AGENTS.md` 与记忆编辑、Sidecar Studio 胶囊复制与本机打开）均不受影响，可正常使用。

## 开发、构建与校验命令

在插件根目录执行：

```bash
# 1. 安装依赖（首次）
npm install

# 2. 将 src/ui/app.js 与 src/ui/styles.css 打包为单文件 dist/app.html
npm run build

# 3. 运行后端与协议自检测试
npm test

# 4. 使用 Antigravity CLI 校验插件清单、MCP 配置与产物完整性
agy plugin validate .
```

## 目录结构速览

- `plugin.json` / `mcp_config.json`：插件清单与 MCP Server 启动配置
- `src/server.mjs`：MCP Server 与全部 `rp_*` / `open_research_projects` 工具实现
- `src/lib/`：原生项目导入、对话读取、多目录文档扫描、离线预览引擎与存储模块
- `src/ui/`：工作台前端源码（`app.js`、`styles.css`、`utils.js`、`components/`）
- `scripts/build.mjs`：基于 `esbuild` 的单文件内联构建脚本（输出 `dist/app.html`，校验体积 `< 10 MiB`）
- `sidecars/bridge/`：可选本地回环对话桥接 Sidecar
- `skills/research-projects/SKILL.md` & `rules/AGENTS.md`：随插件分发的技能与联动规范
