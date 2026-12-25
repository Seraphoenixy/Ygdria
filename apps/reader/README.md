# Ygdria Reader

Reader 与 Ygdria 知识库共用一个安装包和一份 Electron 运行时。它以只读方式显示本地 Markdown、源码和其他 UTF-8 文本，使用独立的进程锁和用户目录，启动时不运行 Fastify、SQLite 或同步服务。

## 共享工作区与正文实现

Reader 使用笔记导入的 `markdownToTiptap` 转换 Markdown，并直接使用笔记的只读 `YgdriaEditor` 显示正文。两端共用正文布局、主题令牌和翻译。普通模式和专注模式都使用正文栏的全部可用宽度。

`.md` 和 `.markdown` 文件按 Markdown 排版。`.mmd` 和 `.mermaid` 文件默认显示[图表预览](#mermaid-图表)，可切换到源码。其他文本文件（如 `.ts`、`.py`、`.json`、`.txt`、`Dockerfile`）按只读代码笔记显示，支持查找和复制原文。语言由文件名或扩展名决定，未识别时显示纯文本。HTML 文件显示源码。超过 100 KiB 的源码不执行语法高亮，超过 10,000 行时省略行号，正文和复制内容保留全部行。

| 功能 | 共享入口 | 两端各自处理的部分 |
| --- | --- | --- |
| 窗口与分栏 | [WorkspaceFrame](../../packages/workspace-ui/src/WorkspaceFrame.tsx)、[WindowControls](../../packages/workspace-ui/src/WindowControls.tsx) | 共享桌面布局、宽度计算、分隔线和窗口按钮，Reader 独立管理窗口及阅读偏好。 |
| 快捷栏、标签与工具栏 | [QuickBar](../../packages/workspace-ui/src/QuickBar.tsx)、[DesktopTabs](../../packages/workspace-ui/src/DesktopTabs.tsx)、[WorkspaceToolbar](../../packages/workspace-ui/src/WorkspaceToolbar.tsx) | Reader 提供文件、查找、历史导航、导出及外部编辑器入口。 |
| 右侧栏 | [InspectorPanel](../../packages/workspace-ui/src/InspectorPanel.tsx) | Reader 显示标题大纲与阅读设置。 |
| 文件树 | [TreeBranch](../../packages/workspace-ui/src/TreeBranch.tsx) | 笔记树提供编辑与拖放，Reader 按需读取已授权目录，提供文件筛选、展开、折叠和打开操作。 |
| 标题大纲 | [NoteOutline](../../packages/workspace-ui/src/NoteOutline.tsx) | 笔记读取编辑器标题，Reader 读取过滤后的文档标题。两端共用层级、折叠、跳转和滚动跟随逻辑。 |
| 正文格式 | `markdown.ts`、`markdown-html.ts`、`editor.css` | 两端共用任务列表分组、表格内笔记引用、文字格式解析和正文样式。Reader 只显示引用标题，任务复选框只读。 |
| 脚注 | `Footnote.tsx`、`document-interactions.ts` | 脚注保留正文中的强调、链接和公式。引用和返回按钮在当前文档内跳转。 |
| 遮盖文字 | `document-interactions.ts` | 点击文字显示内容，点击其他位置恢复遮盖。大纲、Reader 标题锚点和查找结果均排除遮盖内容。 |
| 代码块 | `code-highlighting`、`code-block-host` | 两端使用相同的代码块节点视图。应用提供翻译、剪贴板和图表图片策略。 |
| 公式 | `formula` | 两端按可见范围渲染，Reader 导出 PDF 前激活屏幕外的公式。 |
| 表格列宽 | `reading`、`table-layout.ts` | 两端共用行抽样、单元格测量和列宽分配。Reader 读取 HTML 单元格的 `data-colwidth`，自动列宽随容器宽度和字体变化重新计算。 |
| 查找 | `reading`、`text-search.ts` | Reader 用 DOM Range 显示匹配，笔记保留编辑器选区、替换和撤销。 |
| 图片 | `reading`、`image-resolver.ts` | Reader 通过主进程解析本地路径，笔记通过 API 客户端读取需要鉴权的附件。 |

## 运行

Windows 下安装依赖后，双击仓库根目录的 [start-reader.bat](../../start-reader.bat) 可启动开发版 Reader。把文本文件或项目目录拖到脚本上可直接打开。无参数时显示文件选择入口。

在仓库根目录使用 Node.js 24 和 Corepack 执行以下命令。

```powershell
corepack pnpm install
corepack pnpm dev:reader .
corepack pnpm dev:reader docs/design/design.md
```

第一条启动命令打开仓库目录，优先显示 README。第二条启动命令直接打开设计总览。省略路径时显示文件选择入口。Reader 已经运行时，新文件会交给现有窗口。从旧版静态窗口切换到开发模式前，需先关闭旧窗口。

### 开发热更新

开发版使用 Vite 和 `vite-plugin-electron`，仅监听 `127.0.0.1`，默认端口为 `5174`。端口占用时自动选择下一个可用端口。笔记和 Reader 的开发服务可以同时运行。

| 变更范围 | 开发窗口行为 |
| --- | --- |
| Reader 和共享模块中的 React 组件、CSS | 组件通过 React Fast Refresh 更新，样式直接更新。需要整页刷新时，同一窗口保留已打开的标签页和导航历史。 |
| `src/host/preload.ts` | 重新构建预加载脚本并刷新窗口。 |
| `src/host/main.ts` 及其依赖 | 重新构建并按原启动参数重启 Reader 进程。 |
| 当前文本文件 | 文件变化时重新读取正文，Ctrl+R 也可触发。 |

开发版主进程和预加载脚本输出到 `out/dev`。执行 `corepack pnpm build:reader` 或构建安装包时，Reader 从 `out/ui` 加载静态页面，无需 Vite 服务。

## Windows 分发

```powershell
corepack pnpm dist:win
```

安装包位于 `apps/desktop/dist/Ygdria-<版本>-setup.exe`。安装目录和 `apps/desktop/dist/win-unpacked/` 中可直接双击以下程序，也可将它们分别添加到快速启动软件。安装程序在开始菜单和桌面创建对应的快捷方式。

| 应用 | 图标 | 可执行程序 |
| --- | --- | --- |
| Ygdria | 树形 | `Ygdria.exe` |
| Ygdria Reader | 蓝底书本 | `YgdriaReader.exe` |

安装程序将 Reader 注册为 `.md` 和 `.markdown` 的可选打开方式，保留现有默认应用。使用 `YgdriaReader.exe README.md` 打开文件，使用 `YgdriaReader.exe "D:\My Project"` 打开目录。原有的 `Ygdria.exe README.md` 和 `Ygdria.exe --reader <目录>` 仍可使用。

`YgdriaReader.exe` 调用同目录的 `Ygdria.exe` 后退出，移动解包版时需保留整个目录。两个应用可以同时运行和单独退出，任务管理器中的运行进程均为 `Ygdria.exe`。

## 阅读操作

| 快捷键 | 行为 |
| --- | --- |
| Ctrl+O | 在当前标签打开文件 |
| Ctrl+T | 选择文件并在新标签打开 |
| 中键或 Ctrl/Cmd 单击 | 在新标签打开文件树中的文件或正文中的本地文件链接 |
| Ctrl+Shift+O | 打开项目目录 |
| Ctrl+B | 显示或隐藏左侧文件树 |
| F11 | 进入或退出专注模式 |
| Ctrl+F | 查找正文，最多显示 5000 处匹配 |
| Enter / Shift+Enter | 查找下一处或上一处 |
| Alt+左箭头 / Alt+右箭头 | 后退或前进 |
| Ctrl+R | 重新读取当前文档 |
| Ctrl+W | 关闭当前标签页 |
| Esc | 关闭查找、设置或图表预览 |

文件和目录选择框共用上次选择的位置，重启 Reader 后仍然保留。选择文件时记住文件所在目录，选择项目目录时记住所选目录。Reader 将路径保存在独立配置目录的 `last-open-directory.txt` 中。取消选择、授权失败、拖放和通过启动参数打开文件均不修改记录。首次使用或上次目录不可用时，选择框使用系统默认位置。

单击文件或本地文件链接时，Reader 优先切换到已打开的标签，其他文件在当前标签打开。前进和后退可返回被替换的文档。使用标签栏加号可另开文件。拖入单个文件时复用当前标签，同时拖入多个文件时分别打开。关闭最后一个标签后返回起始页。

左侧显示文件树，筛选框匹配已展开目录中的文件。中间标签可以拖动排序。右侧栏可切换标题大纲和阅读设置。专注模式隐藏快捷栏、文件树、标签栏和右侧栏。切换文档时，文件树自动展开当前路径并标记所选文件。大纲可折叠子标题，点击标题可跳转到对应段落。当前章节在折叠分支内时，大纲标记上级标题。工具栏支持通过本机的 `vscode://` 协议打开当前文件，以及将当前文档另存为 PDF。设置中可选择浅色、纸色或深色，调整字体、字号和行高。选择“恢复笔记排版”可清除这三项覆盖设置。Reader 只在自己的应用目录保存阅读位置和偏好。

### Mermaid 图表

Reader、富文本笔记的代码块和独立代码笔记共用 `@ygdria/editor/diagram`。在笔记中将代码语言设为 Mermaid，编辑时输入源码并点击“预览”，进入阅读模式后默认显示图表。笔记只保存代码和语言。

图表源码按 UTF-8 编码超过 100 KiB 时只显示纯文本。其余图表由 Mermaid 处理。预处理后的文本超过 50,000 个 UTF-16 码元时，预览显示长度超限提示，仍可切换到源码或复制原文。

从文首打开 Markdown 时，Reader 会优先加载靠近文首的图表。同一文档中与首图源码完全相同的图表也会立即激活。其他图表进入视口时立即加载，靠近视口但仍在屏幕外时延后 180 毫秒加载。多块富文本笔记中的只读图表在接近视口或打印时按需加载。

图表默认显示预览。工具栏可以切换到源码、复制原文或放大图表。流程图使用 Mermaid 官方 ELK 布局，保留节点形状和分组。分支与汇合采用正交走线，优先使用边中点，反向或平行连接分开布线。分组标题与竖线重叠时，标题在同一行内避让。时序图沿用 Mermaid 的参与者位置、消息间距和自调用曲线。窗口尺寸只影响预览比例，解析失败时显示源码。

点击图表后可拖动平移，滚轮以指针所在位置为中心缩放。按 `+` 或 `-` 调整比例，按 `0` 显示完整图表，按 `1` 恢复原始大小。按 Esc 返回正文。

没有外部入口的循环流程图以首个声明的节点为入口。相邻矩形节点之间的双向连接在空间足够时使用两条平行直线。跨节点的返回线连接两端的侧边中点。主流程向下时，返回线优先走左侧，主流程向右时优先走下侧。反向图的走线随主流程方向翻转。首选侧遇到阻挡时尝试另一侧。含分组、同向平行边或无法避开障碍的图沿用 ELK 原生布线。

流程图通常使用 `mermaid` 代码块。标记为 `less` 的代码块如果以 `flowchart` 和方向声明开头且包含流程箭头，也会显示图表。

预览和源码视图的复制按钮都复制代码块内的纯文本，保留缩进和换行。普通代码块使用相同的复制方式。Reader 通过主进程写入剪贴板，页面没有读取剪贴板的接口。

### 导出 PDF

点击工具栏的导出按钮后，Reader 先激活屏幕外的公式、表格和代码块，再显示保存对话框。确认保存路径后，Reader 按当前页面生成 A4 PDF，不等待所有图表绘制完成。此时仍在加载的图表可能缺失。取消保存不会写入文件。

## 侧栏宽度

拖动正文两侧的分隔线可分别调整文件树和右侧栏的宽度。分隔线获得焦点后，左右方向键每次调整 8 像素。Reader 在本机分别保存宽度，双击对应分隔线恢复默认值。窗口宽度不超过 900 像素时，右侧栏以抽屉方式显示。

## 文件范围

- 单独打开文件时，相对链接和图片限定在文件所在目录及其子目录。打开项目目录时，范围扩展到该项目目录。需要访问兄弟目录时，请从共同的上级目录打开。
- 文件树按需读取子目录，省略隐藏目录、依赖目录、常见构建输出目录和常见二进制文件。打开目录时依次选择 Markdown README、首个 Markdown 文件、首个非隐藏候选文本文件。正文中的目录链接只查找 Markdown README。
- 当前标签页监听磁盘变化，其他标签页切换时重新读取。正文以 UTF-8 读取，单个文档上限为 16 MiB，本地图片上限为 24 MiB。
- 代码块、KaTeX 公式和 Mermaid 图表均在本地渲染。文档中的 HTML 经过过滤。Reader 从内联样式中提取文字颜色、字号、高亮、段落对齐和有序列表编号格式。远程图片以替代文字显示，点击 HTTP 或 HTTPS 链接会调用系统浏览器。
- 阅读不会新增或更新知识库笔记。需要导入时，可使用 Ygdria 主程序的 Markdown 导入功能。

## 验证

```powershell
corepack pnpm --filter @ygdria/reader test
corepack pnpm --filter @ygdria/editor test src/diagram
```

上述测试使用 Vitest，不启动 Ygdria 或 Reader。
