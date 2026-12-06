# mpi-auto-rename

[English Documentation](README.md)

根据当前对话生成短横线风格（kebab-case）的会话标题。

## 命令

```bash
/auto-rename                 # 根据最近对话生成标题
/auto-rename-force           # 生成标题并直接覆盖已有标题（不询问）
/auto-rename config          # 设置列表：模型、thinking、首条消息自动触发、上下文字符上限
/auto-rename-cancel          # 中止进行中的生成
```

会话已有标题时，`/auto-rename` 会询问：选 **Yes** 覆盖、**No** 保留，或 **Regenerate** 重新生成。`/auto-rename-force` 跳过询问，直接覆盖。

Pi 模型注册表通过所选模型的已配置 provider 发送请求。每次尝试，包括标题格式重试，都会重新解析认证，处理 OAuth 刷新，并应用认证返回的 base URL、请求头和环境设置。本地 provider 可以不使用 API Key。

请求或认证失败时显示 `Auto-rename failed: ...`，已有标题保持不变。生成标题期间，编辑器上方会显示一行进度条（含耗时与模型信息）；鼠标悬停高亮该行，点击直接取消当前生成（与 `/auto-rename-cancel` 相同）。取消会立即清除进度提示。迟到的响应不会改名，也不会清除其他请求的进度提示。

## 配置（`<agentDir>/mpi-auto-rename.json`）

包内随带 `mpi-auto-rename.schema.json`（安装于 `<agentDir>/extensions/mpi-auto-rename/`），可在配置中用 `$schema` 键引用以获得编辑器补全；该键被接受并在写回时保留。

```json
{
  "model": "provider/modelId",
  "thinking": "low",
  "onFirstMessage": true,
  "maxContextChars": 4000
}
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `model` | 继承当前会话模型 | `provider/modelId` |
| `thinking` | 继承当前会话 thinking | 所选模型支持的级别，如 `off`、`low`、`high` |
| `onFirstMessage` | `false`（省略） | 为 `true` 时，在该 session 发出第一条用户消息时生成标题。已有标题、后续轮次或后台命令通知等自定义消息启动的回合不自动触发。 |
| `maxContextChars` | `4000`（省略） | 正整数。先取最近 20 段 user/assistant，再截到该字符数（留尾巴）。 |

`/auto-rename config` 打开设置列表。Enter 编辑该项（`onFirstMessage` 为开关；`maxContextChars` 选 `1000` / `4000` / `8000` / `16000`）；Esc 关闭。改动立即写入。省略 `model` / `thinking`（或设为 `"inherit"`）则跟随当前会话。省略 `maxContextChars`（或设为 `4000`）即用默认值。JSON 可写任意正整数。
