# 常驻、图形和视频回归

本页适用于 Linux 上带原生托盘的 Gador 主线。验证需要重新编译包含图形补丁和常驻组件的浏览器并使用配套启动器。更新前请保存工作，在原浏览器正常退出后再切换到配套版本。遇到下载、表单或未保存的更改提示时，由用户决定是否退出。

## 关窗和退出

图形会话中，直接运行 `gador` 会进入后台模式，运行 `gador --desktop` 会打开桌面窗口。关闭最后一个窗口后，进程和已有的 AgentSpace 继续保留。再次打开应复用同一进程。使用托盘或应用菜单的「退出 Gador」来结束全部任务。运行 `gador --status` 可查询状态。没有托盘宿主时仍可通过桌面入口唤回。设置 `GADOR_BG_TRAY=0` 可以关闭托盘图标。

在 Niri 测试桌面，启动真实托盘监听服务，并确认安装了 Python D-Bus 绑定。运行下面的脚本会在临时档案中分别启动桌面实例和无窗口实例。脚本按浏览器进程号匹配窗口，在两种模式下检查唤回、私密测试页保留、托盘退出和资源释放。

```bash
python3 tests/integration/resident-browser.py /path/to/gador/bin/gador
```

## 离屏视频与图形恢复

Chromium 补丁 0021 处理 Wayland 守护窗口的绘制回调超时，0023 处理离屏缓冲丢失和帧缓冲绑定失败，0024 在 Linux 的同步句柄导入失败时验证内核同步状态，0025 为同一上下文的共享纹理重新绑定原绘制面。尝试次数有上限，无法确认同步完成或上下文已丢失时保留原有错误处理。

离屏宿主按播放器跟踪实际在播的视频。至少有一段视频播放时使用 144 Hz 合成调度，全部暂停或卸载后回到 60 Hz。原生窗口由桌面合成器调度。这里的后台指纯离屏或窗口收起后的 AgentSpace 页面，不覆盖普通隐藏标签页。

在独立的 Wayland 测试会话中使用 Node.js 22 及以上版本和带 libx264 的 FFmpeg。将显示套接字与启动器路径替换为测试环境实际值。每个场景使用新的临时档案、回环端口和控制套接字。

```bash
export GADOR_TEST_WAYLAND_DISPLAY=/path/to/test-wayland-socket
launcher=/path/to/gador/bin/gador
node tests/integration/gador-video.mjs "$launcher" transition offscreen detached mounted remounted
GADOR_VIDEO_FIXTURE=motion node tests/integration/gador-video.mjs "$launcher" offscreen detached switching
GADOR_VIDEO_FIXTURE=motion30 node tests/integration/gador-video.mjs "$launcher" offscreen
```

检查 JSON 中的 GPU 进程号、事件、转储、回调数及播放质量统计。60 帧短片含 600 帧，长片含 1200 帧。验收要求视频回调覆盖率至少 90%，动画每秒至少 45 次且间隔第 95 百分位低于 40 毫秒。挂载、重新挂载和播放中切换的丢帧率至多 1%，其他场景至多 5%。回调在播放开始时注册，第一帧可能先于注册。丢帧数需单独核对。

建议分别执行空闲与并发负载测试。复查日志时同时比对 GPU 编号、进程退出、图形异常与崩溃转储。测试用例通过也可能伴随一次自动重启。每次构建后还应运行开发指南里的完整门禁，使用专用测试套接字。
