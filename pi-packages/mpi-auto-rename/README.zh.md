# mpi-auto-rename

[English Documentation](README.md)

根据当前对话生成短横线风格（kebab-case）的会话标题。

## 命令

```bash
/auto-rename                 # 根据最近对话生成标题
/auto-rename-force           # 生成标题并直接覆盖已有标题（不询问）
/auto-rename config          # 设置列表：模型、thinking、首条消息自动触发、上下文字符上限
/auto-rename help            # 查看命令用法（支持 --help、-h）
/auto-rename-cancel          # 中止进行中的生成
```

传入未识别的子命令或多余参数时直接报用法错误。

会话已有标题时，`/auto-rename` 会询问：选 **Yes** 覆盖、**No** 保留，或 **Regenerate** 重新生成。本轮所有被拒绝的标题都会累积记录，避免多次重试时在几个标题之间来回打转。`/auto-rename-force` 跳过询问，直接覆盖。

Pi 模型注册表通过所选模型的已配置 provider 发送请求。每次尝试，包括标题格式重试，都会重新解析认证，处理 OAuth 刷新，并应用认证返回的 base URL、请求头和环境设置。本地 provider 可以不使用 API Key。

请求或认证失败时显示 `Auto-rename failed: ...`，已有标题保持不变。生成标题期间，编辑器上方会显示一行进度条（含耗时与模型信息）；鼠标悬停高亮该行，点击直接取消当前生成（与 `/auto-rename-cancel` 相同）。取消会立即清除进度提示。迟到的响应不会改名，也不会清除其他请求的进度提示。

## 配置（`<agentDir>/mpi-auto-rename.json`）

包内随带 `mpi-auto-rename.schema.json`（安装于 `<agentDir>/extensions/mpi-auto-rename/`），可在配置中用 `$schema` 键引用以获得编辑器补全；该键在写回时会保留。未知字段、类型错误、格式非法的 `model` 或无效的 `thinking` 值会在加载时直接报错。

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
| `model` | 继承当前会话模型 | `"inherit"` 或 `"provider/modelId"` |
| `thinking` | 继承当前会话 thinking | 可选 `inherit`、`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`；运行时会按目标模型支持范围自动向下收敛。 |
| `onFirstMessage` | `false`（省略） | 为 `true` 时，在会话发出第一条用户消息时后台生成标题。已有标题（包括生成期间用户手动命名的情况）、后续轮次或后台命令通知等自定义消息触发的回合会自动跳过，不弹出覆盖确认框。 |
| `maxContextChars` | `4000`（省略） | 正整数。同时限制对话摘录（超长时优先保留首条用户意图与最近消息）和首条消息触发时的输入长度。 |

`/auto-rename config` 打开设置列表。主列表支持方向键与 `j`/`k`/`g`/`G` 移动，`Enter` 或 `Space` 编辑或切换，`Esc`/`q` 关闭。进入选项列表后可直接输入过滤，用方向键或 `Ctrl+J`/`Ctrl+K` 移动，`Ctrl+D`/`Ctrl+U` 或 `Ctrl+F`/`Ctrl+B` 翻页，`Enter` 应用，`Esc` 返回。切换 `model` 时，若原 `thinking` 级别不被新模型支持，会自动重置为 `inherit`。改动立即写入。省略 `model` / `thinking`（或设为 `"inherit"`）则跟随当前会话；省略 `maxContextChars`（或设为 `4000`）使用默认值，JSON 中可写任意正整数。
