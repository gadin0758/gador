# Gador 双模视频流感知模块（`media-watch`）

独立可插拔媒体感知模块，面向原生 `<video>` 以及**软件渲染（WASM / Canvas 2D / WebGL）**网页播放器（如 B 站、直播、教程视频），提供两种一键切换预设：

- **`stable`（稳定好用模式，默认）**：通过 Chromium Viz 合成器区域裁切（`clip`），无视 WebGL `preserveDrawingBuffer: false` 与跨域画布限制、零黑屏；采用温和帧差去重（阈值 `6`）与 `2×2` 高清时间水印宫格（`1280×720`，质量 `72`），同时采集字幕与弹幕。
- **`economy`（省 Token 模式）**：采用更激进的本地帧差去重（阈值 `14`，静态镜头 0 Token 丢弃）与高密度 `3×3` 紧凑宫格（`960×540`，质量 `52`，**1 张图抵 9 帧画面**），优先返回字幕与弹幕文本摘要。

## 安装与管理

```bash
gador-mod install media-watch
gador-ctl media set --mode stable
gador-ctl media set --mode economy
gador-ctl media inspect <pageId>
gador-ctl media digest <pageId> --mode economy --duration 8
```
