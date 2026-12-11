# dsh-serial-debugger

**中文** ｜ [English](README-EN.md)

[![npm 版本](https://img.shields.io/npm/v/dsh-serial-debugger.svg)](https://www.npmjs.com/package/dsh-serial-debugger) [![License](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE) ![DSH](https://img.shields.io/badge/DSH-0.2.0--rc.1+-blue.svg)

DeepSeek Harness 串口调试插件：支持**串口参数设置**、**数据实时接收与显示**、**数据发送**、**Agent 对串口回传数据的读取与分析**等功能；插件面板位于右侧边栏，界面支持中英文。

- npm 包：`dsh-serial-debugger`
- 仓库：<https://github.com/floydc-sz/dsh-serial-debugger>
- 平台：**Windows / Linux**（Ubuntu 20.04 及以后）

---

## 界面

本插件位于**DeepSeek Harness 主界面的右侧边栏**，以原生标签页的形式存在。

1. 点击主界面最右侧的 **「打开侧边栏」** 图标，打开右侧边栏；
2. 右侧边栏的引导页中列出可打开的标签页，其中一行是 **「串口调试」**；
3. 点击这一行，串口调试界面就在右侧边栏内打开（标签上显示 **「串口调试」**）。

![串口调试面板](docs/screenshot.png)

| 界面区域   | 功能                                                                                                                            |
| ------ | ----------------------------------------------------------------------------------------------------------------------------- |
| 参数区-首行 | 「串口选择」下拉显示设备描述（Windows 系统中如 `COM3:USB-SERIAL CH340`，Linux 系统中如 `/dev/ttyUSB0:FTDI`），可「刷新」重新枚举，无可枚举串口时降级为手输框；同一行右侧依次是「语言」与「帮助」 |
| 参数区-参数 | 「波特率」「停止位」「数据位」「校验位」                                                                                                          |
| 参数区-操作 | 「串口操作」打开/关闭串口，连接后参数锁定；「保存窗口」把接收区导出为 .txt；「清除接收」清空接收区                                                                          |
| 参数区-开关 | 「16进制显示」「DTR」「RTS」「自动滚动」「时间戳」                                                                                                 |
| 接收区    | 换行由数据里的换行符决定；底部状态行显示连接状态、当前参数、收发字节数与行数                                                                                        |
| 发送区-输入 | `Ctrl+Enter` 发送，右侧是「发送」「清除发送」                                                                                                 |
| 发送区-开关 | 输入框**上方**一行：「16进制发送」（`AA 55 01`、`0xAA,0x55` 均可）「发送新行」「定时发送」＋「周期」毫秒                                                            |
| 发送区-文件 | 「打开文件」「发送文件」「停止发送」，右侧是传输进度条与百分比                                                                                               |
| 帮助     | 点击弹出功能说明；点「关闭」关掉说明                                                                                                            |
| 语言     | 「语言」下拉，可选择本插件的中文界面或 English 界面；未选择时界面跟随 DeepSeek Harness 自身语言                                                                 |

颜色与字体取自 DeepSeek Harness 主题 token，明暗主题都跟随宿主。

## 对话中读取串口数据

调试时不必再手动复制接收区：在对话里说一句就行。

- 输入“**读取串口数据**”，Agent 调用本插件的只读工具，取回当前端口收到与发出的数据，据此分析设备回传的信息；输入“读一下最近收到的数据”、“只看新到的串口数据”、“波特率是多少”类似描述，同样有效；要连续跟踪，就让它按 `next` 游标读增量。
- 读的是面板此刻持有的那条串口：面板没打开端口时，拿到的是「未连接」和空列表，不会凭空产生内容。

### 读到的内容

- 端口名、波特率 / 数据位 / 校验位 / 停止位、是否已连接、最近的错误。
- 最近接收（rx）与发送（tx）条目，每条给出字节数、可选的 hex 与 UTF-8 预览。
- 默认 40 条、每条 96 字节，上限 200 条 / 512 字节；超出部分计入 `omitted`，单条截断由 `truncated` 标出。

### 边界与开关

- **只读**：工具不能打开、关闭或写入端口，这些操作只在面板里。
- `serialDebugger` 服务（`ctx.get('serialDebugger')`）对其它插件只提供**只读门面**——`status()`、`listPorts()`、`tail(options)`；写入（`open` / `close` / `send` / `clear`）与未截断的原始快照留在插件内部，只由面板路由使用。面板路由与工具共用同一实现。
- 开关：在 profile 的插件行配置里写 `config: { agentRead: false }` 即可不注册该工具（默认开启），改动需重载插件行生效。
- 信任边界：同一 profile 内已启用的**宿主插件**都能通过该服务读到有界数据；工具是**全局注册**，本 profile 内每个 Agent（含子代理）都可调用——这也是提供开关的原因。跨 profile、跨进程、跨机器均不可达。
- 数据仍只存在宿主内存里（上限 4000 条 / 8 MB），不落盘；只有 Agent 显式调用工具时，返回的那一段才进入会话记录。

## 安装

```powershell
dsh plugin --profile desktop add dsh-serial-debugger
```

也可从本地目录安装（`<本包路径>` 换成本仓库解压后的目录）：

```powershell
dsh plugin --profile desktop add <本包路径>
```

装好后重启 DeepSeek Harness 或让 Hot Module Replacement 生效，再按上面「界面」一节打开面板。

### 系统要求

- **Windows**：串口桥使用 .NET 的 `System.IO.Ports`，由 Windows 自带的 **Windows PowerShell 5.1** 提供，无需额外安装。

- **Linux（Ubuntu 20.04+）**：系统没有 `System.IO.Ports`，串口桥改用 [`serialport`](https://www.npmjs.com/package/serialport) 原生绑定。需要单独装一次：

  ```bash
  dsh plugin --profile <你的 profile> add serialport
  ```

  若 pnpm 报 `ERR_PNPM_IGNORED_BUILDS`，放行 `@serialport/bindings-cpp` 的构建脚本后重装（DeepSeek Harness 的提示条上就有「放行并重新安装」）。

- **预编译与本地编译**：`serialport` 自带预编译二进制；若目标平台没有，会自动尝试本地编译，需要 `build-essential` 与 `python3`。

- **自定义绑定**：环境变量 `DSH_SERIAL_MODULE` 可指向另一个实现（同一套 `SerialPort` 接口），便于离线部署或替换。

- **串口权限**：普通用户默认无权打开 `/dev/ttyUSB*`、`/dev/ttyACM*`。把用户加入串口组后**重新登录**：

  ```bash
  sudo usermod -aG dialout $USER    # Ubuntu / Debian / Fedora
  sudo usermod -aG uucp    $USER    # Arch
  ```

  未加入时打开会得到明确提示。

- **本地接口的访问控制**：路由先交给 DSH 自己的准入检查（`connection.requestRejection`，负责 Host/Origin 校验与浏览器认证），宿主拒绝时原样返回它的 401/403；宿主没有该服务时退回插件自带的 Origin 校验（只接受 `dsh-app://app` 与同源）。响应不再回通配的 `Access-Control-Allow-Origin`。需要放行其它来源时，用环境变量 `DSH_SERIAL_ALLOWED_ORIGINS` 追加（逗号分隔）。

- **DSH `>= 0.2.0-rc.1`**（见 `package.json` 的 `dsh.engines.dsh`）。

## 版本更新

### 1.2.0 · 2026-12-11

- 输入「读取串口数据」，Agent 取回端口状态与最近的收发条目（hex 视图、有界输出、`next` 游标增量），据此分析调试回传
- 对其它插件只暴露只读门面（`status` / `listPorts` / `tail`）；写入与原始快照不外露；面板的 HTTP 路由与工具共用同一实现
- 新增 `agentRead` 配置开关（默认开启），可关闭 Agent 工具；写操作（打开 / 关闭 / 发送）仍只在面板内部，不暴露给模型

### 1.1.8 · 2026-12-04

- 修复：16 进制发送的四条校验提示在英文界面下仍显示中文，现在随「语言」开关切换
- 修复：发送文件读取失败时，面板显示的是键名 `readFileFailed` 而不是提示文案
- 测试：移除烧录用例，新增字典一致性检查——每个字面量键必须存在，且不能有定义未用的键

### 1.1.7 · 2026-12-04

- 面板的 HTTP 路由改为先接入 DSH 自身的准入检查 `connection.requestRejection`（负责 Host/Origin 校验与浏览器认证），宿主拒绝时原样返回它的 401/403；插件自带的 Origin 校验保留给没有该服务的旧宿主
- 宿主准入抛错时按拒绝处理，不会退化成开放路由

### 1.1.6 · 2026-11-30

- 修复安全问题：面板的 HTTP 路由原先没有来源校验，且回通配的 `Access-Control-Allow-Origin`，任何网页都能调用它开/关串口或写入数据。现在只接受 DSH 桌面壳与同源请求，其它来源一律 403，CORS 改为回显被接受的来源
- 新增环境变量 `DSH_SERIAL_ALLOWED_ORIGINS`，供非同源的自定义承载页面使用

### 1.1.5 · 2026-11-13

- 界面说明一节新增截图，可以直接看到面板在右侧边栏中的样子
- 最低 DeepSeek Harness 版本改为 0.2.0-rc.1，并向上兼容所有后续版本（此前只声明兼容 0.2.x）
- 系统要求一行改用 DSH 缩写，其余正文仍使用全称

### 1.1.3 · 2026-11-11

- 文档更新：界面区域表按当前界面重写，帮助、语言、发送区与系统要求的说明都与实现保持一致
- 文档更新：不再使用缩写，DSH 写作 DeepSeek Harness，HMR 写作 Hot Module Replacement

### 1.1.2 · 2026-11-11

- 修复接收区把一次报文拆成好几行显示的问题，跨块的中文也不再乱码
- 打开时间戳后，每一行都带自己的到达时间
- 接收框与发送框更好读：字号更大、边框更清楚、发送框加高
- 发送区重排：发送方式开关移到输入框上方，文件按钮与进度条同行
- 参数区重排：语言选择与串口选择同行，帮助移到首行右侧，控件宽度统一
- 帮助改为弹层表格，一控件一条说明，按界面顺序排列

### 1.1.1 · 2026-11-11

- 修复 Windows 上无法更新本插件的问题（新增的原生模块依赖被安装器拦截）
- Linux 用户改为按需单独安装串口库，见「系统要求」

### 1.1.0 · 2026-11-11

- 新增 Linux 支持（Ubuntu 20.04 及以后），Windows 用法与行为不变

### 1.0.4 · 2026-11-10

- 语言选择并入串口选择所在行，面板更紧凑

### 1.0.3 · 2026-11-10

- 新增界面语言切换（中文 / English），选择会被记住

### 1.0.2 · 2026-11-10

- 新增英文说明 `README-EN.md`

### 1.0.1 · 2026-11-10

- 修正系统要求：串口桥由 Windows 自带的 Windows PowerShell 5.1 提供

### 1.0.0 · 2026-11-10

- 首个版本：串口参数设置、实时接收显示、数据发送

## 许可

MIT，见 [LICENSE](LICENSE)。
