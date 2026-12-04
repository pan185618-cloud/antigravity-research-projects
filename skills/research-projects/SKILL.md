---
name: research-projects
description: 打开与使用科研项目管理全宽工作台（自动导入原生 Antigravity Projects、管理课题阶段与多目录产出文档、编辑项目 AGENTS.md 指令与科研记忆，并与 Sidecar Studio 文档预览联动）。当用户想管理科研项目、浏览某课题所有文档产物、整理项目指令或打开科研项目看板时触发。
---

# 科研项目工作台（Research Projects）

`antigravity-research-projects` 为科研与知识工作者提供独立的全宽项目管理中枢（左侧栏底部 **Plugins → 科研项目**，也可在对话右侧栏通过 `+` 打开）。

## 核心能力

1. **自动导入原生 Antigravity Projects**：自动只读同步 `~/.gemini/config/projects/*.json`（兼容普通目录与 Git 仓库目录，自动过滤系统/插件占位项目）及 `~/.gemini/antigravity/conversation_summaries.db` 的项目历史对话，不修改任何原生配置。
2. **项目卡片总览（Projects）**：按课题阶段（构思 / 数据分析 / 撰稿 / 投稿返修 / 已归档）、关键词、置顶状态筛选和排序，支持新建自定义科研项目。
3. **项目详情工作台**：
   - **Outputs 产出文件中心**：聚合项目全部绑定目录及关联对话的 `.docx / .xlsx / .xls / .csv / .pptx / .pdf / .md / 图片`，支持工作台内高保真离线预览抽屉。
   - **Sidecar Studio 联动**：任意产出文档均可一键复制标准 `sidecar://antigravity-sidecar-studio/studio/?file=...` 预览胶囊、直接发起带文档预览的新对话、在当前对话发送预览联动，或调用本机默认软件 / Finder 打开。
   - **Instructions & Memory & Context & Scheduled**：可视化编辑项目根目录 `AGENTS.md`、管理 `.agents/research-memory.md` 项目记忆、增删额外参考目录、查看关联定时自动化任务。

## 与 Agent 协同

- 引导用户打开工作台时，可调用 `open_research_projects` 工具或提醒用户在左侧栏底部 **Plugins → 科研项目** 点击全宽打开。
- 当用户从工作台复制 `sidecar://antigravity-sidecar-studio/studio/?file=...` 或通过工作台新建对话聚焦某份文档时，直接配合完成分析、润色与预览交付。
