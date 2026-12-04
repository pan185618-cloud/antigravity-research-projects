# 科研项目工作台与 Sidecar Studio 联动规范

- 当用户在科研项目上下文中提及或请求查看某份本地文档（`.docx` / `.xlsx` / `.xls` / `.csv` / `.pptx` / `.pdf` / `.md` / 图片）时，如果已安装 `antigravity-sidecar-studio`，优先在回复中附带标准的 Sidecar Studio 预览胶囊：
  `[在 Sidecar Studio 中打开 <文件名>](sidecar://antigravity-sidecar-studio/studio/?file=<URL编码绝对路径>)`
- 当用户通过「科研项目工作台」发起对话并附带参考文件时，优先直接检查该文件并同步给出 Sidecar Studio 预览入口，方便用户在右侧栏一边预览批注、一边讨论修改。
- 当项目根目录下存在 `.agents/research-memory.md` 时，在承接科研数据分析与文稿写作任务前可优先参考其中的课题背景与阶段结论。
