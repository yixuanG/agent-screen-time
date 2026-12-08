# Agent Screen Time（会话屏幕时间）

适用于 [T3 Code Extensions](https://github.com/ZiHao256/t3code-extensions) 的零定时器、低功耗、用户无感会话级 Screen Time 计时器扩展。

## 核心特点

- **彻底零定时器**：不运行任何 `setInterval` / `setTimeout` 后台轮询，仅在窗口焦点、可见性、会话切换与退出事件边沿闭合区间。
- **用户无感与多维统计**：默认在聊天窗口零 DOM 渲染（可选开启静默角落胶囊，采用 C-flip 延迟 CSS 离散切换实现零定时器平滑读秒/读分与 1 分钟自动暂停状态翻转，跨天与切换对话持续累计不重置），不索取 macOS 辅助功能/录屏权限；在 **设置 → 扩展 → 会话屏幕时间** 按对话、项目、模型与时间范围（今日 / 7天 / 30天 / 全部）查看统计。
- **可选按 Harness 缓存停留提示（默认关闭）**：可在设置中开启「按 Harness 显示缓存停留提示」，在对话空闲或等待批准/回复时提示当前工具与模型的 Prompt Cache 剩余窗口与停留时间（Claude / OpenAI GPT-5.6+ / Gemini / DeepSeek / Grok / 多模型网关按模型自动匹配，并支持按 Harness 自定义 5 分钟 / 1 小时 / 24 小时 / 尽力缓存 / 关闭）。采用 **C-flip 延迟 CSS 离散切换**（0 个 JS 定时器、0 个连续动画、最多 16 个 1ms 离散状态翻转），悬浮查看精确到秒的停留时间与预计复用 token 数，避免缓存失效后重复消耗上下文。
- **按天分片存储与保留策略**：数据本地保存在 IndexedDB（`host.storage`），按本地日期（`day:YYYY-MM-DD`）分片，零写放大，不触碰 T3 核心 `statev2.sqlite`，支持配置数据保留周期（30 / 90 / 365 天或永久保留）。
- **异常时段防护与数据导出**：默认支持**无操作 1 分钟自动暂停**（仅认可真实鼠标移动、点击、手动文本滚动、对话框输入与中文 IME 输入，严格排除大模型流式生成触发的自动滚动与合成事件；可在偏好中开关），结合单调时钟与墙钟自动剔除系统休眠时间，并提供未锁屏静置上限（15 / 30 / 60 / 120 分钟）、完整 JSON 备份与防公式注入的 UTF-8 CSV 导出。

完整架构与状态机不变量说明请参阅 [docs/DESIGN.md](docs/DESIGN.md)（英文说明见 [README.en.md](README.en.md)）。

## 安装（开发/本地加载）

1. 先安装并打开 [T3 Code Extensions](https://github.com/ZiHao256/t3code-extensions)（需支持 `apiVersion: 7`，即宿主 0.8.0+）。
2. 进入 **设置 → 扩展 → 添加本地扩展**，选择本仓库根目录即可加载。

## 测试

需要 Node.js >= 22（零 npm 依赖）：

```bash
npm test
```

## 许可

[MIT](LICENSE)
