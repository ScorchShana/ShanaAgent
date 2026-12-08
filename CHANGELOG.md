# CHANGELOG

## 未发布

- **新增**：Bash 自动放行扩展至只读系统/资源查询（`df`/`free`/`lsblk`/`lscpu`/`ps`/`pgrep`/`ss`/`netstat`/`du`/`getconf`/`which`/`command -v` 等，仅查询选项，带路径操作数须解析到区内；进程/端口输出放行即进入模型上下文）、校验和与文件信息（`sha384sum`/`sha512sum`/`b2sum`/`hexdump`/`strings`/`namei`）、归档列举（`tar -tf`/`unzip -l`/`gzip -l`，归档须区内）与受限 `find`/`fd`/`tree`（仅导航/测试/打印谓词，任何执行、写入或删除动作询问，符号链接跟随要求根下无链接并执行前复扫）。`auto` 下新增区内 `mv`（file→file、file→dir、dir→不存在或同区改名；两个已存在目录的合并询问），与 `cp` 共用真实路径校验与执行前复验。

- **新增**：只读 Git 查询批次经闭集白名单自动放行：`status`/`log`/`diff`/`show`/`blame`/`branch`（仅列出）/`tag -l`/`remote -v`/`ls-tree`/`describe`/`for-each-ref`/`rev-list`/`merge-base`/`name-rev`/`show-ref`/`cat-file`/`count-objects`/`reflog show`/`stash list` 等；危险旗标（`--output`/`-O`/`--textconv`/`--ext-diff`/`--filters`/`--no-index`）与写子命令仍询问。配置黑名单新增执行向量项（textconv/外部 diff、pager、alias、filter），仅核对仓库本地配置；全局/系统配置（如 git-lfs）属可信环境不核对。

- **新增**：受限递归 `grep`。支持 `-r`/`-R`（可与 `-n`/`-F`/`-i` 组合）、`--recursive`/`--dereference-recursive` 及 `--include`/`--exclude`/`--exclude-dir`；模式必须显式给出，搜索根为显式操作数或递归模式下默认的当前目录，全部须解析到区内普通文件或目录。`grep -r` 不跟随遍历中发现的符号链接，可直接放行；`grep -R` 会跟随链接，要求每个搜索根下没有符号链接（根自身可指向区内目录）。根下特殊文件无论哪种模式都询问。分析时扫描根下条目，执行前复扫，新增符号链接、特殊文件或不可读目录转人工审批。`-e`/`-f`/`--exclude-from`/`--directories=recurse` 等其他选项仍询问。

- **新增**：首版形式表列出的无写入形式只读 Bash 命令支持单层通配符（如 `cat *.md`、`grep TODO docs/*.md`、`head -20 *.txt`）。仅展开未加引号的 `*`/`?`；分析阶段按 bash 默认隐藏项规则、大小写不敏感并按任意长度匹配 `?` 的超集展开，读取文件的命令逐项核对区内真实目标，匹配名不得以 `-` 开头，单个模式匹配数上限 256；执行前复验匹配集合，读取文件的命令同时复验每个目标。绝对路径、递归/多层、`..` 路径段、反斜杠、区外前缀、变量/花括号/波浪号/方括号展开及含写入形式命令（如 `xxd`/`uniq`/`sed`/`cp`）中的通配符仍询问。`head`/`tail` 同时接受合并 `-n5`/`-c5` 与 legacy `-5` 计数。

- **新增**：Windows 上 Bash 分析器接受工作区内绝对路径的两种无歧义形式——原生盘符 `D:/…` 与 Git Bash 的 MSYS 盘符 `/d/…`。分析阶段归一化为原生绝对路径，沿用同一套真实路径、`.git`、硬链接与执行前复验规则；启动前用 Git Bash 的 `cygpath -am` 复核 MSYS 前缀的挂载映射，不一致仍询问。盘符相对 `D:x`、UNC、反斜杠形式、盘符后冒号（NTFS ADS）、保留设备名与绝对通配符保持人工；Linux/WSL 的绝对路径行为不变。

- **修复**：`xxd` 的第二个文件操作数此前被当作读取，`xxd a.txt out.bin` 可能在 `auto` 下绕过写入目标校验（`.git`、区外、硬链接与同路径读写冲突）。现按写入处理：`xxd a.txt missing.bin` 作为新建文件在 `auto` 放行、`confirm` 询问，已有硬链接或 `.git` 目标询问；纯读取形式 `xxd a.txt`、`xxd a.txt -` 不变。

- **修复**：首个 Run 发出即取消、或流式中途取消时状态栏 Context 变 0。Context 改为 Core 维护的单一权威值，经快照直供状态栏（展示层不再自读 usage 选值）：优先"最近一次可信实测 prompt + 未测量增量估算"，无可信锚点（取消的零占位 usage、压后、/resume 重建等）用全量估算（含系统提示词、工具 Schema 与全部消息）并加 `~` 前缀；未知显 `—`（不再把 null 伪装成 0）。每 Turn、Run 收尾（含取消）、压缩、`/new`、`/resume`、启动同步维护；压后纯估算、新实测落盘自动重新锚定。`compaction.finished` 的 `contextTokens` 估算字段与快照 `contextEstimateTokens`/`contextBaselineTokens` 随之退役；Cache/Speed 累计口径不变。

- **新增**：三态审批模式 `confirm / auto / full`（每 Session 持久化，缺省 auto）。confirm 逐次审批区外读取（skills 只读豁免）、所有 write/edit 和所有 bash。auto 直接放行区内 write/edit，逐次审批区外写入，并使用 Bash 会话授权与本地保守 analyzer 判定 Bash 调用。full 免除审批，保留路径复验、UTF-8、限额与取消边界。使用 `/mode [confirm|auto|full]` 查询或切换，Run 起点冻结模式，状态栏显示当前模式。
- **变更**：`/mode confirm` 取代 `/mode readonly`，原来由模式直接拒绝的工具调用改为逐次询问。旧 v6 Session 的 `readonly` 元数据在持锁打开时迁移为 `confirm`，历史记录保留。
- **新增**：Bash 自动审批补充常用只读命令（`nl`、`tac`、`fold`、`fmt`、`paste`、`comm`、`join`、`basename`、`dirname`、`seq`、`file`、`stat`、`realpath`、`readlink`、`od`、`xxd`、`base64`、`md5sum`、`sha1sum`、`cksum`），并支持这些命令通过 `>`、`>>`、`tee` 在 `auto` 下写入工作区。`sed` 仅放行数值地址 `p`/`d` 的输出形式，以及无备份、单文件、非符号链接、单硬链接、非 `.git` 的受限 `sed -i`；启动前复验文件身份。同一命令或同一管道内对同一路径既读又写（如 `cat a.txt > a.txt`、`sed -i ... > a.txt`）转为人工，`.git` 同时按词法路径和真实路径拒绝。`rg` 放行安全选项与区内搜索根，可解析到任意工作区外的 `rg`/`rg.exe`，但拒绝预处理执行、跟随符号链接、外部配置注入和工作区内同名可执行文件。`sort`、`find`、`awk`、`jq`、`du` 等仍人工审批。Session Schema 零变更。
- **移除**：辅助决策模型子系统整体删除（decision-service / decision-model-config-store / `prompts/decision.md` / 生命周期探测）。`~/.shana/decision-model.json` 不再读取，用户文件保留不动。会话授权收缩为仅 bash 精确命令字符串——文件工具"本会话允许"不再产生授权（auto 区内写本就免审批，区外写逐次人工不可豁免）。
- **破坏性变更**：Session 格式升级 v5 → v6（meta `autoDecisionEnabled` 布尔替换为可选 `approvalMode` 枚举，缺省 auto）。v2–v5 Session 不再可读（文件保留不删除，列表跳过），不迁移、不降级。**勿混跑新旧版本**：旧版二进制无法读取 v6 Session。
- **破坏性变更**：`settings.json` 移除 `decisionTimeoutMs`。严格未知键拒绝保留：旧 settings 含该键将启动失败（报"未知字段"），**迁移方法：从 settings.json 删除该键**。
- 变更：`/` 命令菜单直接列出 `~/.shana/skills` 下的全部 `/skill:<name>` 项（命令在前、skill 按名排序追加在后，前缀匹配过滤），不必先敲 `/skill:` 才加载。按需读目录、无缓存（运行期间新增 skill 立即可补全）；删除 `/skill:` 占位项（语法提示保留在未知命令提示中）；`/skill:` 前缀行为、两次 Enter 确认与运行中禁用门控不变。
- **变更**：提示词与 skill 读取点代码侧 CRLF→LF 归一化（系统提示词、工具描述、skill 引导语模板、SKILL.md 快照、压缩指令及未注入时的 constitution 回退）。模型可见字节不再受 `core.autocrlf=true` checkout 影响；新 skill 快照恒存 LF，旧 CRLF 快照按原文渲染、不迁移。升级后旧会话首个 Run 因工具描述字节变化触发一次锚定回退，属预期。`read` 工具与 AGENTS.md 加载的逐字契约不变（edit 匹配依赖原文）。
- **修复**：取消一轮之后，该 Session 的每个后续请求都失败于 `SDK dropped or synthesized tool history`。pi-ai 的共享 `transformMessages` 按设计整条丢弃 `stopReason` 为 `error`/`aborted` 的 assistant 消息，却保留其工具结果，使结果成为孤儿并必然命中回放完整性自检；该 aborted 记录永久存在，故障因此不可自愈（此前只能靠 `/compact` 覆盖或 `/new` 绕开）。回放收口 `prepareReplay` 现在在配对校验通过后，把发送侧副本的 `stopReason` 对齐为 `toolUse`：该字段从不进 OpenAI 请求体，模型可见字节、KV-cache 前缀与 usage 锚定比较均不变，Context 与 Session 记录恒存原文。修复位于读取/发送侧，已 brick 的 Session 升级后自动恢复。Session v6 Schema 零变更。
- **变更**：归一化后零 call 的 aborted 轮（纯文本中断，或仅半截 call）按既有 `truncated` 理由排除出 Context，History 保留原文，TUI 淡化并标注"此轮未进入有效上下文"。此前这类轮只带一条孤立的中断标注进上下文（pi-ai 整条丢弃其 assistant 消息，标注与实际发送内容不符）；排除后取消 Run 归为既有的"零 Turn 取消 Run"，中断信号改由下一条 Prompt 的渲染期前缀 `[The previous request was interrupted before completion.]` 承载（不落盘），重试提示退回原 Prompt。有可配对 call 的中断轮待遇不变（进 Context 并附中断标注）。检查点一致性随之收口：`run_finished` 边界改按"无可**回放** Turn"判定（与压缩规划同判据），`tool_result`/`assistant_message` 边界仍按"完整"判定，故改动前写下的检查点保持有效。Session v6 Schema 零变更。

## 0.4.0 — 2026-11-20

- **修复**：自动压缩和手动 `/compact` 按 Run 选择保留范围。新请求开始前单独保留本次输入；执行途中和手动压缩优先保留最近的有效 Run，预算不足时保留所属用户输入和最近连续 Turn。摘要主路径仅发送截至覆盖边界的原始消息前缀。恢复旧 checkpoint 时会补回跨边界 Turn 的用户输入，沿用现有 Session 字段。旧版程序可能无法恢复采用零 Turn Run 结束记录作为边界的新 checkpoint。

- **新增**：Skill 显式调用 `/skill:<name> [请求]`。提交时同步加载 `~/.shana/skills/<name>/SKILL.md` 快照（剥 frontmatter、UTF-8 严格解码、realpath 防 symlink 逃逸），失败在 Run 开始前报错——不创建 Session/Run、状态保持空闲、草稿保留可改后重提。模型侧渲染为 `<skill name location>` + 引导语 + 快照正文 + `</skill>` + 空行 + 请求原文（空请求允许）；中断前缀叠加在最前；正式请求/压缩摘要输入/锚定重建共用同一渲染内核，逐字同构。System Prompt 零改动；压缩摘要保留执行中 skill 的指令要点。
- **新增**：`~/.shana/skills` 只读豁免区——read/glob/grep/view_image 恒允许、无需审批或决策；write/edit/bash 不豁免，skills 写入仍属区外逐次人工审批且会话授权不能豁免。四工具描述同步例外句（首次升级后工具 Schema 变化触发一次锚定回退，属预期）。
- **新增**：TUI skill 卡片——蓝色标题 `skill:<name>` 默认折叠、点击展开快照 Markdown 正文，置于请求气泡之前；气泡只显示请求原文（空请求不渲染气泡）；resume/重启回放由记录快照派生。`/skill:` 补全菜单按需读目录（无缓存，运行期间新增 skill 立即可补全），两次 Enter 确认；会话标题与列表预览剥命令前缀（空请求回退 `skill:<name>`）。
- **破坏性变更**：Session 格式升级 v4 → v5（meta 与首条记录均 `version: 5`；`user_prompt` 新增可选 `skill` 快照字段，`text` 恒存含命令的完整原文）。v2/v3/v4 Session 不再可读（文件保留不删除，列表跳过），不迁移、不降级。**勿混跑新旧版本**：旧版二进制无法读取 v5 Session。

## 0.2.6 — 2026-11-19

- 新增：kitty 协议终端下 view_image 的 jpeg/webp 真图显示。sharp 后台异步转码为 PNG：渲染期同步查表，未命中先显示文本回退行，就绪后自动重渲染出真图；EXIF 方向自动旋转，长边超过 2048px 只缩不放（显示最高 14 行，远超所需），动图 webp 取首帧。转码为纯显示层缓存：Session 记录保留原图 base64，不落盘、格式零变更，resume 后按需重转码。iTerm2 与无协议终端行为不变。新增依赖 sharp（native prebuild，Windows x64 / Linux x64）。

## 0.2.5 — 2026-11-19

- **变更**：压缩覆盖的历史记录不再整段淡化——压前的 Prompt/回复/工具卡/提示保留原配色，工具卡背景按真实结果状态着色，压前 view_image 卡展开正常显示真图（失败卡片仍淡化且不渲染图像）。压缩分隔线文案改为 `compacted`，摘要展开/折叠提示改为英文（`Click to expand/collapse the chat summary`）。
- **变更**：删除零 Turn 取消 Run 的独立取消标注（经用户裁决）。取消 Run 的 Prompt 裸进上下文，其下一条 Prompt 渲染期前置 `[The previous request was interrupted before completion.]`：仅渲染期注入、从不落盘，`user_prompt` 记录恒存用户原文，正式请求/压缩摘要输入/锚定重建同源一致；TUI 在对应 Prompt 前显示同构 notice，用户气泡仍为原文。半截文本取消（aborted Turn）的中断标注与失败/未知标注不变；Session v4 Schema 零变更，旧 Session 重建自动获得新行为。
- **变更**：TUI 斜杠命令菜单 Enter 由"补全并立即执行"改为"仅补全"（与 Tab/鼠标点击一致）；命令需第二次 Enter 才执行，选中项先填入输入区供确认或追加参数。
- **新增**：`/compact [重点]`，重点追加到压缩指令末尾的 `Additional focus` 段，仅本次摘要请求可见、不入库、不参与 `promptVersion`。
- **变更**：状态栏 Cache/Speed 改为整段对话累计口径——跨 Run、跨压缩持续累加，压缩不再重置；生成摘要那次请求的用量（随 checkpoint 落盘的 `usage`）同样计入，重启 / `/resume` 后累计完整。Context 口径不变（仍为最近实测，被最新 checkpoint 覆盖时改显 `~` 估算）。
- **破坏性变更**：Session 格式升级 v2 → v4（meta 与首条记录均 `version: 4`；v3 从未发布，不单独留档）。v2 / v3 Session 不再可读（文件保留不删除，列表跳过），不迁移、不降级。**勿混跑新旧版本**：旧版二进制无法读取 v4 Session（列表会被 v4 meta 阻断）。
- **新增**：checkpoint 记录新增可选 `usage`（摘要请求的 `input/cacheRead/output/durationMs`），用于 Cache/Speed 跨重启累计；Provider 未报告耗时时不写 `durationMs`，只计 token。
- 新增：第七工具 `view_image`（条件启用）——仅当前模型 `input` 含 `image` 时注册；只读查看 png/jpg/jpeg/webp（扩展名白名单 + magic 校验，mimeType 以内容为准），大小上限 `viewImageMaxBytes`（默认 5 MiB）；仅成功携带单图（base64 + 宽高），权限同 read。非视觉模型回放含图历史时渲染期替换为显式占位文本，记录永久保留、切回视觉模型可逆。
- 新增：TUI 内联图片——view_image 成功卡片在 kitty 协议终端 + PNG 显示真图（最高 14 行），其余终端/格式显示文本回退行；失败卡片不渲染图像。jpeg/webp → PNG 转码为后续项。
- 变更：上下文/压缩/锚定按模型能力双模态渲染与计费——image 块按 `ceil(w×h/750)` 钳位 [256,16384] 估算（解析失败回退 4096）；压缩回退阶梯每档丢图换占位；视觉↔文本切换由工具集快照校验捕获，锚定保守回退纯估算。

## 0.2.4 — 2026-11-18

- 优化：流式 Markdown 渲染改为"稳定前缀保持解析 + 尾部增量解析"。此前流式期间尾部窗口之前的内容按纯文本输出，前面的粗体/标题/代码块格式会消失、结束后才恢复。现在增量扫描器只在块安全位置（围栏/LaTeX/注释之外的空行、闭合围栏、ATX 标题、分隔线）推进稳定边界；稳定前缀按块增量词法分析并复用块级渲染缓存（每块只渲染一次），每个 delta 只重解析尾部当前开放块。病态超大尾部（>16KB 或 >32 行，如单条超长行/超巨未闭合代码块）降级为原有界纯文本预览；结束流式一律全文重 lex 精确校正（松散列表续接、引用链接、边界间距等漂移在此修正）。Thinking 预览复用同一组件自动受益。
- 修复：压缩完成后状态栏 Context 立即更新。此前 Context 数字取自最后一条 assistant 的实测 usage，压缩不产生新实测 → Run 内压缩要等下一次响应落盘才恢复，手动 /compact 后长期停在压缩前旧值。现在 compaction.finished 携带压后纯估算（Run 内与手动路径均覆盖，重建失败不影响压缩本身），Controller 快照新增 contextEstimateTokens（/new、/resume 清空）；最新 checkpoint 覆盖被测量 assistant 时状态栏改显估算并加 ~ 前缀区分实测，新实测落盘后自动切回；checkpoint 损坏时保持实测显示不崩溃。
- 变更：半截推理"写入剥离 + 读取兜底"（经用户授权修订 I5 审计范围）。取消时 aborted partial 的 thinking 块在落盘前剥离：推理草稿无续写价值，回传可能误导模型与压缩摘要；纯思考取消剥离后无实质内容不落盘，Run 走零 Turn 取消标注。旧记录中已落盘的 aborted thinking 构建上下文时剥离（读取兜底），TUI 同构不显示（含取消收尾窗口期）；完成 Turn 的 thinking 与流式实时 Thinking 展示不变。架构 I5/§6/§7 同步修订；Session v2 Schema 零变更。
- 变更：pi-ai 升级 1.4.0 → 1.5.2（保持精确固定）。工具 Schema 改直传 JSON Schema（1.5.0 起主入口移除 TypeBox 再导出，删除 `Type.Unsafe` 包装，不新增直接依赖）；默认 compat 新增 `requiresToolsWithToolHistory: true`（显式配置优先）：1.5.1 起无工具请求默认省略 tools 字段，此默认值维持压缩摘要请求发送 `tools: []`、与旧版请求前缀逐字一致，保护 prompt cache 前缀与端点兼容性。已对照 1.5.2 源码确认非 OpenAI 端点不新增 `prompt_cache_key` 等字段；真实 Provider 双端点压缩摘要（fallback 路径）、多轮工具回归 11 用例与 Session v2 真实回放全部通过。
- 变更：Run 默认 Turn 上限 40 → 200，长任务不再频繁被轮数上限打断。命中上限仍执行完最后完整工具批次后以 `turn_limit` 收尾；`settings.json` 的 `maxTurns` 覆盖机制与架构 outcome 集合不变。

## 0.2.3 — 2026-11-17

- 新增：用户取消后的上下文重设计。取消不再丢弃已生成的内容：完整生成的响应如实落盘进上下文；未执行的工具调用诚实记 `not_executed`；aborted Turn 在可配对 call 均有确定结果时附中断标注进上下文，半截 call（id/name 缺失或重复）构建上下文时剥离、History 留原文；零 Turn 取消 Run 的 Prompt 附取消标注。门控与恢复语义不变（不自动重放、不继承旧授权）。
- 新增：unknown 工具结果受控进上下文。unknown 结果/缺结果（崩溃窗口）Turn 受控进入上下文：缺结果渲染期合成显式 unknown 占位（不落盘、绝不写成确定态），Turn 末附询问标注（不重试、不假设成败、先请用户核实）；用户 Prompt 恒进上下文，零 Turn 失败 Run 附失败标注；压缩边界相应放宽（纯缺结果 Turn 可以 assistant 作边界，覆盖范围内零 Turn Prompt 进摘要输入，摘要保留未解决 unknown 事实）。迭代中途抛错时以已累积流式片段诚实合成 partial，usage 零值占位表示"未计数"。Session v2 Schema 零变更。
- 新增：TUI 历史标记与上下文同构。失败零 Turn Prompt 与 unknown Turn 附标注 notice、缺结果卡片展示合成占位；被排除 Turn 与压缩覆盖记录段级淡化；压缩分隔线携带摘要正文，默认折叠、点击展开 `<conversation_summary>` 全文。标记全部派生自有效上下文计划，与模型所见一致。
- 新增：压缩/可行性判定的 token 数 usage 锚定。改为"最近一次可信实测 prompt（input+cacheRead+cacheWrite）+ 未测量增量估算"：Turn 结束后以响应 usage 锚定；Run 起点以记录中最近可信实测锚定，须前缀重建逐条一致、模型身份与工具 Schema（run_started settings 快照）校验通过；usage 缺失/全零占位、换模型、校验不符或压后重建时回退纯估算。修复字符估算对代码/JSON 低估约 10%、使 0.8 阈值的实际触发点漂移到真实窗口约 90% 的问题（如 256k 窗口到 230k 才压缩）。架构 §7 补充锚定规则；压缩内部相对预算保持纯估算。
- 修复：write 新建文件后展开卡片的历史 Diff 只显示一行 "Diff unavailable"。write 新建文件现在记录空快照 `priorContent: ""`（覆盖已有文件仍记录旧文件全量快照），TUI 可重建全新增行 Diff，与审批时的预览一致。架构 priorContent 不变量与 Tool.md 同步修订（经用户确认）；旧 Session 中无该字段的记录仍如实显示 unavailable，不捏造 Diff。Session 格式与版本不变。

## 0.2.2 — 2026-11-17

- 新增：审批 UX 自动展开/折叠与视线追踪。工具等待人工审批时自动展开卡片（展示审批摘要与 Diff 预览）并定位；审批结束后自动折叠（仅折叠自动展开的，用户手动展开/折叠的不动），放行时追踪到同 Run 下一个工具，拒绝/取消或无下一个工具时恢复追底。纯展示层，不改 Core 事件、存储与审批焦点。

## 0.2.1 — 2026-11-17

- 新增：bash 运行中实时输出。命令执行期间 TUI 每秒自动刷新输出尾部（最后 5 行），取消即清除、完成后折叠回最终结果；纯展示层，送模型与持久化的最终裁剪结果不变。
