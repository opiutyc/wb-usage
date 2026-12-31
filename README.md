# wb-usage — WorkBuddy 用量小胶囊

一个常驻桌面的悬浮小窗，盯着 AI 桌面助手 **WorkBuddy** 当前会话的 token 用量：缓存命中率、首 token 延迟、输出速度、模型 / 工具用时，以及「最新一轮」「最近调用」。

数据全部来自本机会话日志（`~/.workbuddy/logs`），**只读、不联网、不上传**。

> 非官方项目，与 WorkBuddy 官方无关。它依赖 WorkBuddy 的本地日志格式，版本升级后可能失效。

## 为什么做它

- WorkBuddy 自带的上下文统计比较粗略，看不到每轮缓存命中、首 token、输出速度这些细节；
- 5.14.1 起正式版关闭了远程调试端口，早期「注入官方窗口」的外挂方案失效。于是改成**独立 Electron 小窗**：自带一份从本机 WorkBuddy 复制出来的运行时，不注入、不 hook、不占调试端口，只读日志文件。

## 界面与交互

- **胶囊**常驻桌面，点一下展开成卡片，再点收起；右键 → 退出面板
- 同一套指标分三块：**会话统计**（整个会话累计）、**最新一轮**（按 `conversation_request_id` 聚合）、**最近调用**（最近 3 次模型调用）
- 指标：调用次数、轮次 / 步数、缓存命中率（两位小数）、上下文、缓存读取、输出、输出速度、首 token、模型用时、工具用时、总计
- **自动跟随当前选中的会话**：读 `~/.workbuddy/logs/renderer.log` 心跳里的 `currentConversationId`（约 5 秒延迟）；标题右侧 `▾` 可手动挑最近 40 个会话，顶部「自动跟随当前会话」可切回
- **拖动**：胶囊拖到任意位置（松手记住）；展开状态下按住胶囊也能拖，拖到屏幕顶端附近自动改为向下展开，贴边时卡片高度自动缩短；双击胶囊复位
- **毛玻璃**：展开时调用 Win10 背景模糊（`SetWindowCompositionAttribute`，BLURBEHIND），并用 `SetWindowRgn` 把窗口裁成「卡片 ∪ 胶囊」的圆角形状，模糊不会溢出到圆角外；鼠标在形状之外直接穿透
- **只在 WorkBuddy 在前台时显示**：`fgwatch.py` 每 150ms 查一次前台窗口，离开持续 0.35s 才隐藏（防瞬切闪烁），切回恢复；隐藏时 `panel.log` 记 `fg lost: <进程> pid=<n> "<标题>"`。fgwatch 异常退出会被主进程自动拉起并记 `fgwatch exit/restart`
- **动画**：横向展开 + 纵向弹出 + 文字淡入，收起动画镜像；参数都在 `panel/app/panel.html` 的 CSS 里
- **输入自愈**：偶发点胶囊没反应（Chromium 输入状态卡死）时，自动检测并重启自己
- 登录后通过启动文件夹里的 `wb-usage-panel.vbs` 自动拉起（`setup.ps1` 生成，可跳过）

## 数据来源

| 内容 | 来源 |
|---|---|
| 每次模型调用 / 工具调用的 token 与耗时 | `~/.workbuddy/logs/<date>/<time>__<hash>.log` 里的 `model_call.completed` / `tool.call.completed` |
| 当前选中的会话 | `~/.workbuddy/logs/renderer.log` 心跳中的 `currentConversationId` |
| 会话标题 | `~/.workbuddy/workbuddy.db`（只读，`node:sqlite`） |

可用环境变量覆盖路径：`WB_LOG_ROOT`（默认 `~/.workbuddy/logs`）、`WB_DB`（默认 `~/.workbuddy/workbuddy.db`）。

## 架构

```text
~/.workbuddy/logs/... ──fs.watch──▶ engine.js ──onState──▶ main.js ──IPC──▶ panel.html
~/.workbuddy/logs/renderer.log ──tail──▶ main.js（跟随焦点会话）
                                          ├─ blurwin.py  （stdin 命令：模糊 + 窗口裁剪）
                                          └─ fgwatch.py  （stdout：前台是否为 WorkBuddy）
panel/runtime/WorkBuddy-app.exe  ← setup.ps1 从本机 WorkBuddy 复制并打补丁的 Electron 运行时
```

- `engine.js`：纯 Node，无第三方依赖。解析日志并聚合，`fs.watch` 事件驱动 + 80ms debounce，30 秒一次兜底对齐；增量读取（记录文件偏移）
- `panel/app/main.js`：Electron 主进程。窗口 / 拖动 / 展开布局 / 模糊裁剪 / 焦点跟随 / 退出与复位 / 点击死锁自愈
- `panel/app/panel.html`：界面、动画与渲染，自定义滚动条
- `panel/blurwin.py`：常驻助手，Win32 API 做模糊、`SetWindowRgn` 裁剪、`HWND_TOPMOST` 置顶守护；异常退出会被主进程 2 秒后重拉，并重新绑定 hwnd、恢复展开态模糊、让页面补发窗口区域
- `panel/fgwatch.py`：前台窗口监视

## 目录结构

```text
wb-usage/
├─ engine.js                 日志解析与聚合
├─ setup.ps1                 安装 / 更新：复制运行时、打补丁、部署 app、写自启项
├─ watchdog.vbs              可选看门狗：面板不在就静默拉起（配合每 10 分钟的计划任务）
├─ tools/disable_fuses.py    关闭两个 asar 校验 fuse
├─ panel/
│  ├─ app/                   面板源码（main.js / panel.html / package.json）
│  ├─ blurwin.py
│  ├─ fgwatch.py
│  └─ runtime/               部署时生成，不入库（来自本机 WorkBuddy 的 Electron 运行时）
├─ LICENSE
└─ README.md
```

## 安装

前置条件：

- Windows 10 / 11
- 本机装有 WorkBuddy 桌面版（开发与测试用的是 **5.14.1**；从 `versions/<ver>/` 目录复制 `WorkBuddy-app.exe` 等运行时文件）
- Python 3（`blurwin.py` / `fgwatch.py` 以及 fuse 补丁都用它；主进程会在 PATH、WorkBuddy 自带解释器 `~/.workbuddy/binaries/python/versions/*/python.exe`、常见 Python 安装目录里自动找，也可用 `WB_PANEL_PYTHON` 指定）

```powershell
git clone https://github.com/opiutyc/wb-usage.git
cd wb-usage
powershell -ExecutionPolicy Bypass -File setup.ps1
```

`setup.ps1` 做四件事：

1. 自动探测（或 `-WorkBuddyDir "<...>\WorkBuddy\versions\5.14.1"` 指定）WorkBuddy 版本目录，把 Electron 运行时复制到 `panel/runtime/`（跳过 WorkBuddy 自己的 `resources`、`*.bak` 等；约 260 MB）
2. 用 `tools/disable_fuses.py` 把 `WorkBuddy-app.exe` 的 fuse 4 和 5（`EnableEmbeddedAsarIntegrityValidation`、`OnlyLoadAppFromAsar`）从 `1` 改 `0`，允许它加载我们的 `resources/app`
3. 把 `panel/app/*` 复制到 `panel/runtime/resources/app/`
4. 在 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\wb-usage-panel.vbs` 写入自启项，并启动面板

其它开关：`-Force` 重拷运行时；`-NoAutostart` 不写自启；`-NoLaunch` 只部署不启动；`-WorkBuddyDir` 手动指定源目录。

**改了 `panel/app` 之后**：右键胶囊退出面板，再跑一次 `setup.ps1`（已存在运行时会自动跳过复制，只重新部署 app）。

### 看门狗（可选）

WorkBuddy 原地更新时会清理同名进程（面板运行时也叫 `WorkBuddy-app.exe`），而登录自启不会在更新后立刻重跑。可以加一条每 10 分钟运行的计划任务，面板不在就把它拉起来：

```powershell
schtasks /Create /F /SC MINUTE /MO 10 /TN "wb-usage-watchdog" /TR "wscript.exe \"<仓库绝对路径>\watchdog.vbs\""
```

`watchdog.vbs` 只按完整路径核对 `panel\runtime\WorkBuddy-app.exe` 是否在跑，不在就隐藏启动，不做别的。

> `panel/runtime` 是 WorkBuddy 的 Electron 运行时副本，版权不属于本项目，**不在仓库里**，也不要再分发。

## 调试

- `WB_PANEL_DEBUG_PORT=9339` 启动面板会打开 Chromium 调试端口（`http://127.0.0.1:9339/json`），可用 CDP 脚本驱动点击做回归测试（展开/收起/拖动/双击复位）
- `panel/panel.log` 只增不减，启动时超过 2MB 会滚到 `panel.log.1`；日志里 `fg lost:` 记录是谁抢了前台、`fgwatch/blur helper exit/restart` 记录助手进程生死
- 辅助脚本路径可用 `WB_PANEL_PYTHON` 指定；引擎日志/数据库路径可用 `WB_LOG_ROOT` / `WB_DB` 覆盖

## 已知限制

- 只支持 Windows（依赖 Win32 API 与启动文件夹）
- 死绑 WorkBuddy 5.14.1 的日志字段与 `renderer.log` 心跳；官方更新后可能需要跟着改解析
- 跟随焦点会话最多约 5 秒延迟（心跳频率决定）
- Win10 系统模糊没有半径参数，强度只能靠底色不透明度调；亚克力模式（accent state 4）在 Win10 上拖动会留残影，所以用 BLURBEHIND（state 3）
- 需要系统 `python` 在 PATH 上

## 设计取舍与踩过的坑

- **为什么不注入官方窗口**：5.14.1 把远程调试端口锁在开发模式里，强行改环境变量风险大且每次更新易碎。独立窗口 + 复制运行时，对官方进程零侵入。
- **事件驱动而非轮询**：日志是追加写的，`fs.watch` 当天目录 + 80ms 去抖足够；再配 30 秒一次兜底对齐（防丢失事件）。空闲时几乎不占 CPU。
- **拖动只能 `setBounds(x, y, 固定宽, 固定高)`，不能 `setPosition`**：125% 缩放下 `setPosition` 每次调用会把窗口宽高各涨 1px，拖一秒窗口就能从 308×736 长到 521×955。
- **拖动松手兜底不能用 `GetAsyncKeyState`**：如果 WorkBuddy 以管理员身份运行（高完整性进程），而面板由计划任务/启动文件夹以普通权限拉起（中完整性），UIPI 会让低权限辅助进程在高权限窗口处于前台时一直读到"左键没按"——早期用 python 看门狗查左键状态，结果拖动 0.1 秒就被误判松手掐断。现在由页面负责：`pointerup`/`pointercancel` 结束拖动，`pointermove` 里发现 `e.buttons` 已不含左键（松手事件丢失）也补发 `drag-end`。
- **模糊为什么只留在卡片上**：Win10 accent 模糊作用于整个窗口矩形、不认圆角；但会跟随 `SetWindowRgn` 裁剪，所以前端每帧上报卡片与胶囊的矩形，主进程换算成物理像素设成「卡片圆角 ∪ 胶囊圆角」区域，区域外点击自然穿透。
- **隐藏为什么用 `setOpacity(0)` 而不是 `hide()`**：`hide()/show()`、把窗口移出屏幕、设为 owned window 三种「消失再回来」之后，实测 Chromium 会吞掉真实鼠标的 `pointerdown`，只来 `pointerup`，胶囊就点不开了。透明度的方式不改可见性 / 位置 / 尺寸，输入链路正常。
- **点不动时的自愈**：页面检测到「只有 `pointerup`、没有 `pointerdown`」就通知主进程；第一次先软复位，15 秒内第二次直接 `app.relaunch()`。
- **任务栏为什么偶尔冒出一个条**：Electron 的 `skipTaskbar` 只是在当前任务栏里删掉这一项，窗口本身没有 tool-window 标记；一旦 `explorer.exe` 重启、任务栏重建，它就会重新被列出来（点它的关闭还会把面板一起关掉）。所以 `blurwin.py` 额外给窗口设了 `WS_EX_TOOLWINDOW`，任务栏重建也会跳过它。
- **置顶也会掉队**：窗口可能还带着 `WS_EX_TOPMOST` 标志，却已经不在置顶 z 序里（实测见过：z 序掉到二三十个普通窗口后面，被别的窗口完全盖住，看起来像"消失了"）。所以主进程每 8 秒让 `blurwin.py` 发一次 `ontop`（`SetWindowPos(HWND_TOPMOST, SWP_NOACTIVATE)`）重新置顶，切回前台时也补一次；不抢焦点。
- **动画**：`@keyframes` 分两段——胶囊先横向伸展（与纵向弹出并行），卡片高度按 cubic-bezier 弹出（小幅过冲 + 阻尼回弹），文字稍晚淡入；收起是反向且更快。

## 卸载

1. 右键胶囊 → 退出面板
2. 删除 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\wb-usage-panel.vbs`
3. 删除本目录（`wb-usage/`）

## License

代码以 [MIT](LICENSE) 许可发布。`panel/runtime/` 下的 Electron 运行时不在许可范围内（来自本机 WorkBuddy 安装目录）。
