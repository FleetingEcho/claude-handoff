# claude-handoff 设计说明

`claude-handoff` 是给 Claude Code 准备的自动交接班系统，移植自 [`pi-handoff`](https://github.com/FleetingEcho/pi-handoff)，共用同一套磁盘格式。

AI 每次工作都会把进度、决定和下一步整理好。下次重新打开、切换会话，甚至换一个 AI，也能直接接着做，不需要用户重新解释背景。

## 它解决什么问题

普通 AI 会话经常遇到这些问题：

- 新会话不知道之前做过什么。
- 对话被压缩后容易忘记细节。
- 不同 Git branch 的工作混在一起。
- 项目经验散落在多个 branch 中。
- 用户需要反复解释测试命令、架构约定和踩过的坑。

`claude-handoff` 把重要状态保存在会话之外，让不同会话和不同 agent 都能继续使用。

## 三层记忆

| 记忆 | 范围 | 保存什么 |
|---|---|---|
| Branch handoff | 当前 Git branch | 当前目标、进度、决定、相关文件和下一步 |
| Project knowledge | 整个项目 | 架构、约定、工作流程、可复用决策和常见坑 |
| Pinned rules | 整个项目 | 绝对不能违反的规则和用户明确偏好 |

可以把它理解成一个团队：

- `handoff.md` 是每个小组自己的交接班记录。
- `project.md` 是整个团队共享的知识库。
- Pinned rules 是所有人都必须遵守的红线。

## 为什么每个 branch 单独保存

不同 branch 往往在处理完全不同的任务：`main` 在准备发布，`feature/auth` 在开发登录，`fix/payment` 在排查支付问题。共用一个 handoff，任务状态很容易互相污染。因此每个 branch 都有自己的 `handoff.md`，切换 Git branch 时会自动切换。

测试命令、架构规范和部署流程等知识通常与 branch 无关，所以统一放进 `project.md`，供所有 branch 使用。

## 它是怎么工作的

正常使用时，用户不需要维护任何文件：

1. 插件记录每轮对话中真正有用的信息。
2. 内容积累到一定程度后，在后台调用模型。
3. 模型把新内容合并进当前 branch 的 `handoff.md`。
4. 下一次会话开始时，插件自动把 branch handoff 和 project knowledge 放入上下文。
5. 新会话可以直接从上次进度继续。

### 它怎么自动监测对话

pi 版本是进程内扩展，可以直接在内存里缓存 agent 事件。Claude Code 的 hook 是**独立的短生命周期子进程**，两次调用之间没有内存，所以这里换了一个更可靠的做法：直接读取 Claude Code 本来就在维护的会话记录文件（Claude Code 的 transcript JSONL），每次只读取上次游标之后新增的字节。

| Hook 事件 | 插件做什么 |
|---|---|
| `SessionStart` | 把 branch handoff、project knowledge 和 pinned rules 作为上下文注入 |
| `UserPromptSubmit` | 仅当本会话还没有注入过时补一次（`SessionStart` 时 store 还是空的情况）|
| `Stop` | 读取本轮新增的会话记录，脱敏、限长后追加一条 `turn_end` event，并检查是否达到自动 refresh 条件 |
| `PreCompact` | 上下文压缩前强制收集并触发 refresh，避免重要状态只留在旧上下文里 |
| `SessionEnd` | 收尾收集；只做文件 I/O，不阻塞退出 |

这一步不调用模型，也不做复杂的语义判断，只保留继续工作可能需要的材料：

- 用户要求了什么。
- Assistant 做了什么、得出了什么结果。
- 调用了哪些工具以及关键输出。
- 哪些文件成功被修改（工具调用与其结果通过 `tool_use_id` 配对，只有真正成功的写入才计入）。

为了避免一次异常大的对话撑爆文件，每条用户消息、assistant 内容和工具结果都有单项长度限制；整个 turn 最多保存约 12,000 个 excerpt 字符和 200 个变更文件路径。写入前还会进行敏感信息过滤。

漏掉一次 hook 调用不会丢数据：游标没有前进，下一次会一并读到。

真正的“哪些信息值得长期保留”由后面的 refresh 模型完成，而不是由收集器判断。收集器负责忠实、便宜地收集原料，summarizer 才负责提炼。

### 它怎么自动调用模型

每次收到 `Stop`，插件都会检查两个计数：

- 已积累多少轮对话（默认 3 轮）。
- 尚未合并进 handoff 的 event 大约有多少字符（默认 8,000）。

任意一个条件满足就启动 refresh。3 轮是正常节奏；8,000 字符是针对超大回合的安全阀。阈值可以通过 `CLAUDE_HANDOFF_THRESHOLD_TURNS` 和 `CLAUDE_HANDOFF_THRESHOLD_CHARS` 调整。

hook 进程里没有会话模型句柄，所以 refresh 通过 `claude -p --max-turns 1` 子进程 完成——直接复用用户已有的登录，不需要额外的 API key。子进程带着 `CLAUDE_HANDOFF_CHILD=1`，所有 hook 看到这个变量会立即退出，因此**总结自己不会被再次收集和总结**。

refresh 的执行过程：

1. 从 `events.jsonl` 读取尚未处理的 events。
2. 连同当前 `handoff.md`、project knowledge 和 pinned rules 一起交给模型。
3. 要求模型把新事件合并进七个固定 section。
4. 校验模型输出的结构和大小。
5. 原子写回 `handoff.md`。
6. 只把这次真正处理过的 event 标记为已 refresh。

pi 用进程内队列串行执行 refresh；这里换成 branch store 里的**锁文件**，带 PID 存活检测和超时判定。refresh 跑在 detached 后台进程里，任何 hook 都不会因为模型调用而卡住对话、压缩或退出。即使 refresh 被跳过或失败，events 仍然在磁盘上，只是延后合并。

所有文件都保存在项目之外，不会污染 Git 仓库：

```text
~/.agent/agent-handoff/<project>/
├── project.md
├── project-candidates.json
├── project-meta.json
└── <branch>/
    ├── handoff.md
    ├── events.jsonl
    ├── meta.json
    └── agent-state.json
```

`agent-state.json` 是本移植版新增的，只存 hook 自己的游标和注入指纹，属于缓存：丢了最多重读一次，不会丢事件。

## Project knowledge 如何产生

插件不会随便把某个 branch 的内容当作整个项目的事实，而是采用“提取、建议、人工确认”的流程：

1. 扫描多个 branch 的 handoff（只扫描自上次以来有变化的）。
2. 找出可能长期有用的知识。
3. 生成 project suggestions。
4. 用户逐条 review。
5. 用户确认后才写入 `project.md`。

建议不仅能新增知识，还能替换过时知识、删除错误知识，或者撤回已经被新证据推翻但尚未 review 的建议。每个批次成功后都会 checkpoint，中断后可以续跑而不用重复付费。

## Project knowledge 和 pins 的区别

Project knowledge 是可以持续维护的普通项目知识；Pinned rules 是不能被自动摘要修改的硬规则。

> Project knowledge 是“这个项目通常怎么工作”。
>
> Pinned rules 是“无论如何都必须遵守什么”。

## 关于 status line

Claude Code 没有给插件提供 status line 扩展点，pi 版本也没有用到，所以这个移植版不实现 status line。

## 可靠性设计

- 文件使用原子替换，避免写到一半损坏。
- 多进程通过短时间文件锁协调写入。
- 两个 AI 同时总结时，不会覆盖更新的版本。
- 刷新期间新产生的事件仍会留给下一批处理。
- Cursor 只会推进到真正交给模型的事件。
- JSON 损坏时会尽量恢复；单行损坏会跳过而不是中断整轮。
- 敏感信息会在写入、发送给模型前、以及模型输出后三个位置过滤。
- 所有持久化文件都有容量限制和自动清理：`events.jsonl` 最多 1,000 行或 4 MB；handoff 超长时按 section 压缩，不会直接把末尾的“下一步”删除。
- Hook 本身是 best-effort：任何异常都被吞掉并以 0 退出，这个插件永远不会成为会话失败的原因。

## 日常使用

通常什么都不用做，正常工作即可。常用命令如下：

```text
/handoff status
/handoff flush
/handoff clear
/handoff project refresh
/handoff project
/handoff pin <硬规则>
```

## 一句话总结

> `claude-handoff` 把 AI 编程过程中的短期任务状态、长期项目知识和不可违反的规则分层保存，让 AI 能跨会话、跨 branch、甚至跨工具持续工作，同时通过人工 review 防止错误知识自动扩散。
