# Antigravity Stats WebUI

独立的 Antigravity **上下文统计与调用统计** 本地 WebUI 看板。核心统计与计价算法提取自开源项目 `antigravity-context-viewer`（MIT），彻底剥离了 Electron ASAR 补丁、CDP 注入、联网更新等入侵式模块。

## 特性

- **严格纯离线只读**：仅读取本地 `~/.gemini/antigravity`（Desktop）与 `~/.gemini/antigravity-cli`（CLI）的 `transcript.jsonl`、只读 `.db` 以及既有 `pricing_ledger_v1.json` / `token_usage_archive_v2.json`，绝不修改原目录任何文件、不发任何外部网络请求。
- **仅监听本地回环**：服务默认绑定 `127.0.0.1:56789`（端口冲突自动顺延）。
- **五大功能视图**：
  1. **总览看板**：周期 Token 统计（输入 / 缓存 / 输出 / 思考）、缓存命中率、预估费用、平均速度、每日趋势图与日历活跃热力图。
  2. **会话上下文**：全量 Desktop + CLI 会话上下文占用进度条、单会话上下文增长曲线、压缩/裁剪事件标注、按 Turn 轮次与子 Agent 拆解。
  3. **模型与速度分析**：各模型调用数、Token 拆解、缓存命中率、平均/中位 TPS、TTFT 与速度分布散点图。
  4. **调用日志明细**：逐次 LLM 请求表，支持多条件筛选、分页与一键跳转对应会话详情。
  5. **模型价格配置**：自定义覆盖各模型 Input / Cache Read / Output 单价（保存至本项目 `data/custom-pricing.json`），保存后全站费用即时重算。

## 快速启动

环境要求：**Node.js >= 22.4.0**（使用内置 `node:sqlite`）。

```bash
# 安装依赖
npm install

# 构建前端静态资源
npm run build

# 启动独立服务并自动打开浏览器
npm start
```

Windows 下也可直接双击 `start.bat` 启动。

开发模式（同时启动 API 与 Vite 热更新）：

```bash
npm run dev
```

## 可选环境变量与参数

- `PORT` / `--port 56789`：指定本地监听端口
- `--no-open`：启动时不自动打开浏览器
- `AG_DIR`：自定义桌面端 `.gemini/antigravity` 目录路径
- `AG_CLI_DIR`：自定义 CLI `.gemini/antigravity-cli` 目录路径
- `AG_EXTRA_AG_DIRS` / `AG_EXTRA_CLI_DIRS`：额外扫描目录（分号或逗号分隔）
