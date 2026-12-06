# Bash 调用审批策略

工具参数校验和路径准备完成后，先检查当前会话对**原始命令字符串**的显式授权。命中后直接执行，命令包含的参数、空白和重定向均须完全相同。授权跨 confirm/auto 有效，即使工作树或文件内容发生变化，也按同一命令复用。权限总则见 [架构 §5](./ShanaAgentArchitecture.md#5-工具系统与权限)。

## 未命中会话授权时的规则

- `confirm` 自动放行可确认的只读调用。
- `auto` 还允许可确认的区内普通写入。区内普通文件可以新建、追加、覆盖或截断。
- 删除、移动、链接操作、区外访问、特殊文件和未知命令在以上两种模式下询问用户。递归读取默认询问；`rg` 的受限形式与 `sed -i` 的受限原地替换是下表列出的明确例外。
- `full` 直接通过审批。会话授权命中或 full 均无需加载解析器。工具参数校验、超时和取消照常生效。

## 判定表

| Bash 调用 | 判定条件与示例 | `confirm` | `auto` | `full` |
| --- | --- | --- | --- | --- |
| 无文件目标的只读操作 | 已知命令和参数，如 `pwd`、`printf '%s\n' 'hello'` | 自动放行 | 自动放行 | 放行 |
| 区内非递归读取 | 实际读取目标都在区内，如 `cat "docs/a b.md"`、`wc -l < input.txt`、`ls docs` | 自动放行 | 自动放行 | 放行 |
| 受限 `rg` 搜索 | 仅安全选项，显式或默认搜索根均在区内；不跟随符号链接、不加载外部配置、不执行预处理命令 | 自动放行 | 自动放行 | 放行 |
| 区内切换工作目录 | 目标是可确认位于区内的现有目录，且同次调用中后续命令的工作目录可以跟踪 | 按只读规则判定 | 自动放行目录切换，后续命令按各自规则判定 | 放行 |
| 创建目录 | 如 `mkdir -p out/a`。沿指定路径创建缺失的父目录，每一级都能确认在区内 | 询问 | 自动放行 | 放行 |
| 创建、追加或覆盖普通文件 | 如 `touch out/a.txt`、`cat input.txt > out/result.txt`、`printf '%s\n' done >> out/log.txt`。所有源路径和最终落点都须确认在区内；同一命令或同一管道内对同一路径既读又写（如 `cat a.txt > a.txt`）询问 | 询问 | 自动放行 | 放行 |
| 受限 `sed -i` 原地替换 | 仅无备份 `-i`、单文件、数值地址 `p`/`d`；目标须为区内非 `.git`、非符号链接、单硬链接普通文件，且不得在同命令/同管道内对该文件额外读写 | 询问 | 自动放行 | 放行 |
| 删除、移动或递归操作 | 如 `rm a.txt`、`mv a.txt b.txt`、`cp -R src out`、`ls -R docs`。整个范围在区内也须审批 | 询问 | 询问 | 放行 |
| 创建或替换链接 | 如 `ln`、`ln -s` | 询问 | 询问 | 放行 |
| 区外读写或访问特殊文件 | 任一真实目标在区外，包括区内符号链接指向区外。设备、命名管道等特殊目标也询问 | 询问 | 询问 | 放行 |
| 路径或操作范围无法确认 | 如 `ls` 之外的通配符、变量生成的路径、无法跟踪的 `cd`，或当前平台无法明确解释的路径 | 询问 | 询问 | 放行 |
| Git 提交、远端访问或仓库状态变更 | 如 `git commit`、`git push`、拉取、暂存、重置及直接写入 `.git` 路径 | 询问 | 询问 | 放行 |
| 允许的只读 Git 查询 | `git rev-parse --show-toplevel`、`git ls-files --cached`，须符合下节的仓库和索引范围条件 | 按只读规则判定 | 自动放行 | 放行 |
| 其他 Git 查询 | 如 `git status` 可能写回索引 | 询问 | 询问 | 放行 |
| 命令效果未知或分析失败 | 如未知命令或选项、执行脚本、未支持的命令替换、语法树出现 `ERROR` 或 `MISSING`、分析器异常 | 询问 | 询问 | 放行 |

## 首版自动放行的命令形式

下表列出支持的命令和参数形式。可确认只读的形式在 `confirm` 和 `auto` 下自动放行。涉及普通文件写入的形式仅在 `auto` 下自动放行，并应用上表的路径与副作用规则。

| 操作 | 示例 | 放行条件 |
| --- | --- | --- |
| 搜索指定文件 | `grep -nF -- TODO src/main.ts`、`ls -la \| grep -i optim` | 输入是显式指定的区内普通文件，或无文件操作数（读 stdin；管道喂入或 EOF）。`grep` 递归搜索询问；`rg` 仅按下行受限形式放行 |
| 受限 `rg` 搜索 | `rg -n -i TODO src`、`rg -g '*.ts' -- TODO src` | 仅安全输出/匹配选项与 `-g`/`-t`/`-T`/计数/上下文/深度/颜色选项；拒绝 `--pre`、`--hostname-bin`、`--pager`、`-L`/`--follow`、`--hidden`、`--no-ignore`、`-f`、`--config` 等。模式必须显式给出，搜索根为显式操作数或当前目录，全部须解析到区内普通文件或目录；`-` 表示 stdin。`RIPGREP_CONFIG_PATH` 非空时整次询问。命令可解析到任意工作区外的 `rg`/`rg.exe`，工作区内同名可执行文件仍询问 |
| 通配符列名 | `ls *.md`、`ls docs/*`、`ls .*` | 仅 `ls`（`-R`/`-L`/`-H` 等选项仍询问）。只校验首个通配符前的字面前缀目录（无前缀则当前目录）位于区内，首个通配符之后不得再出现 `/`；不逐匹配展开，匹配项是指向区外的符号链接时也放行（`ls` 只读链接本体）。前缀目录存在任何 `-` 开头目录项即询问（防裸 `*` 匹配出 `-R`/`-L` 选项注入），启动前复验同款检查，残余窗口与既有符号链接声明同级。`{}`/`~`/`$`/`[]`/`..`、区外前缀（如 `ls ../*`）询问；空匹配放行（bash 原样传参、ls 报错无副作用） |
| 比较文件 | `diff -u a.txt b.txt`、`cmp a.bin b.bin` | 两个目标都是区内普通文件 |
| 校验文件和检查类型 | `sha256sum -- a.txt`、`md5sum a.txt`、`sha1sum a.txt`、`cksum a.txt`、`test -f a.txt` | 核对实际目标位于区内。`test -f` 可检查路径已知但文件尚不存在的目标；校验和命令可无文件或使用 `-` 读 stdin |
| 文件信息与编码 | `file a.txt`、`stat -c %s a.txt`、`realpath a.txt`、`readlink a.txt`、`od -An -tx1 a.txt`、`xxd a.txt`、`base64 -d a.txt` | 仅支持表中明确选项；所有路径目标须解析到区内。`file` 拒绝 `-m`/`-C`，`stat` 拒绝 `-L`，`readlink` 拒绝 `-f`，`xxd` 拒绝 `-r`，第二个文件操作数按写入处理并核对输出目标（区内、`.git`、硬链接、同路径读写冲突同样适用），`-` 表示 stdin/stdout；`MAGIC` 非空时整次询问 |
| 处理文本 | `cut -d , -f 1 data.csv`、`tr -d '\r' < input.txt`、`uniq input.txt`、`head -n 5 a.txt`、`tail -n +2 a.txt`、`nl -ba a.txt`、`tac a.txt`、`fold -w 80 a.txt`、`fmt -w 80 a.txt`、`paste -d , a.txt b.txt`、`comm a.txt b.txt`、`join a.txt b.txt` | 仅支持明确识别的参数。`uniq` 带第二个文件操作数时按写入处理，并核对输出目标。`head`/`tail` 只收分离的 `-n N`/`-c N`（`+N` 允许）与区内文件，可无文件（读 stdin）；`-f`/`--follow` 族、合并与 legacy 数字形式询问。`nl` 仅 `-ba`；`fold`/`fmt` 仅分离 `-w N`，`fold` 另收 `-s`；`paste` 仅 `-d` 单字符或 `\t`/`\n` 与 `-s`；`comm` 仅 `-1`/`-2`/`-3` 的组合；`join` 仅两个文件。`-` 可表示 stdin |
| 字符串与数字 | `basename docs/a.md`、`dirname docs/a.md`、`seq 1 5` | 不访问文件系统。`basename`/`dirname` 仅字面量操作数；`seq` 仅 1–3 个整数参数 |
| `sed` 输出 | `sed -n '1,5p' a.txt`、`sed '1,5d' a.txt` | 脚本仅允许可选数值地址（`N` 或 `N,M`）后接 `p` 或 `d`；可无文件或使用 `-` 读 stdin。拒绝 `-e`、`-f`、`s///`、`e`/`w`/`r` 等命令与标志 |
| 受限 `sed -i` | `sed -i '1,5d' a.txt`、`sed -n -i '1,5p' a.txt` | 仅 `auto` 自动放行。只收无备份后缀的 `-i`，恰好一个已存在的区内普通文件；拒绝 `.git`、最终符号链接、硬链接、setuid/setgid 文件、stdin，以及同命令/同管道内对该文件的额外读写。启动前复验真实路径、文件类型、设备/inode、mode 与硬链接数。GNU sed 仍可能通过同目录临时文件加 rename 完成替换，崩溃时可能遗留临时文件，ACL/xattr 保留由 sed 实现决定 |
| 非递归复制 | `cp -- input.txt out/result.txt`、`cp -- input.txt out/` | 源文件和最终落点均在区内。目标为已有目录时，检查最终落点 `out/input.txt`。`-R`、`-a`、`--remove-destination` 询问 |
| 管道写入 | `printf '%s\n' done \| tee -a -- out/log.txt` | 核对管道的每一段，以及 `tee` 的每个输出目标。已有目标须为区内普通文件 |
| 显式截断 | `truncate -s 0 -- out/result.txt` | 所有写入目标均可确认位于区内，已有目标须为普通文件 |

`sort` 首版仍询问。即使省略 `-o`，较大的输入也可能让它写入临时文件。`find`、`awk`、`jq`、`du` 等递归、复杂过滤器或额外文件效果命令仍询问。见 [GNU Coreutils 手册](https://www.gnu.org/software/coreutils/manual/coreutils.html)。

### 同路径读写冲突与 `.git` 别名

- analyzer 记录每个路径的读写效果及所属命令/管道。同一命令内（含重定向）或同一管道内，如果同一真实路径既读又写，整次调用询问，例如 `cat a.txt > a.txt`、`cat a.txt | tee a.txt`、`cp a.txt a.txt`、`sed -i '1,5d' a.txt > a.txt`。不同顺序命令之间的读写分别判定，`printf '%s\n' x > a.txt && cat a.txt` 与 `cat a.txt; printf '%s\n' x > a.txt` 不触发该冲突。
- 写入目标同时按词法绝对路径和真实路径拒绝任一分量为 `.git` 的路径。因此 `.git` 若是指向区内目录的符号链接/junction，经 `.git/...` 写入仍然询问。

### `auto` 下的目录切换与 Git 查询

| 命令形式 | 自动放行条件 |
| --- | --- |
| `cd -- ./docs` | 字面量目标按 Bash 的路径规则解析为区内现有目录。`cd -- ./docs && wc -l guide.md` 中的 `guide.md` 以切换后的目录为基准核对。无法确定后续命令的工作目录时，整次调用询问。`;` 顺序链（如 `ls docs; wc -l docs/guide.md`）各段按各自规则判定，但 `;` 不保证前段成功，任何含 `cd` 的 `;` 链整次询问 |
| `cd /d/ws && cat a.txt`、`cat D:/ws/a.txt` | Windows 接受工作区内绝对路径的两种字面量形式：原生盘符 `D:/…` 与 Git Bash 的 MSYS 盘符 `/d/…`（仅正斜杠）。归一化后与相对路径走同一套真实目标、`.git`、硬链接和执行前复验规则；启动前用 Git Bash 的 `cygpath -am` 复核 `/d` 的挂载映射，不一致仍询问。盘符相对 `D:x`、UNC、反斜杠形式、盘符后冒号（NTFS ADS）、保留设备名和绝对通配符不自动放行 |
| `git rev-parse --show-toplevel` | 实际工作树根目录和 Git 元数据目录均在工作区内 |
| `git ls-files --cached` | 实际工作树根目录、Git 元数据目录和所用索引均在工作区内 |

Git 查询核对真实工作树、工作树专属 Git 目录和公共元数据目录。列出索引时还核对实际索引（含 `GIT_INDEX_FILE`）和 split index 引用的共享文件。共享索引在区内且无其他硬链接时，auto 允许 Git 更新时间戳，confirm 询问。分析和复验均只读检查索引。超出分析大小预算、配置或索引格式无法确认时询问。查询行为见 [git-rev-parse](https://git-scm.com/docs/git-rev-parse) 和 [git-ls-files](https://git-scm.com/docs/git-ls-files)。

## 整次调用的判定顺序

1. 授权未命中且模式需要分析时，按需加载 `tree-sitter-bash`，解析整条原始命令。解析失败、缺失节点、未知语法或不支持的展开均询问。
2. 合并各段命令和重定向的效果。任一部分需要审批，就在启动 Bash 前询问一次。例如 `cat input.txt && git fetch` 需在读取文件前询问；`cat input.txt | wc -l` 的两段都可确认只读时即可放行；`;` 顺序链同理逐段判定（末尾悬空分号询问）。
3. 每个目标按实际效果核对。`cat input.txt > out/result.txt` 同时读写。管道或条件列表中的目录变化必须能跟踪，`cd -- ./docs && wc -l guide.md` 从 docs 解析 guide.md。
4. 「允许一次」仅批准当前调用。「本会话允许」记录完整原始命令。自动分析放行的调用在启动前复验执行环境及已确定的目标，目标变化返回路径错误。

## 实际路径的判定

- 从 Bash 实际使用的工作目录出发，检查路径参数和重定向目标。`cp input.txt out/` 的最终写入目标是 `out/input.txt`。`echo '$HOME'` 的参数是字面文本，`cat "$HOME/a.txt"` 的参数是动态文件路径。
- 已有目标核对真实路径和文件类型。新建目标从最近的现存父目录向下核对。拟自动执行的调用在启动前复验已确定的路径。写入目标同时按词法路径和真实路径拒绝 `.git`，防止 `.git` 符号链接/junction 指向区内目录后绕过检查。
- `rg` 只复验搜索根；默认不跟随符号链接，因此根目录内后续新增的符号链接不会被递归读取。`rg` 仍可能读取全局或父级 `.gitignore`、工作区内 `.ignore`/`.gitignore` 及其符号链接目标作为忽略元数据；当前不输出这些文件的内容，也不把该元数据读取纳入路径复验，这是受限 `rg` 的已知残余边界。`sed -i` 额外复验最终目标的文件身份与硬链接数，但复验与执行间仍可能发生并发修改，临时文件/rename 的残余窗口与既有 TOCTOU 声明同级。
- Windows 使用 Git Bash，Linux/WSL 使用系统 Bash。首版优先覆盖含义明确的字面量相对路径；Windows 另接受工作区内 `D:/…`（原生盘符）与 `/d/…`（MSYS 盘符）两种绝对形式，分析阶段归一化为原生路径，启动前用 `cygpath -am` 确认 MSYS 前缀的挂载映射。其他绝对路径仅在可以按同一平台的 Bash 语义确认真实目标时，才适用相同的区内规则。文件工具（read/glob/grep/write/edit/view_image）共用默认 `X: ↔ /x` 词法映射接受 `/d/…`，但不在启动前调用 `cygpath`；自定义挂载下可能与实际 Git Bash 映射不一致，这是已接受的差异。

命令与选项的具体识别范围见 [`src/security/bash-policy.ts`](./src/security/bash-policy.ts)，Git 范围核验见 [`src/security/bash-git-policy.ts`](./src/security/bash-git-policy.ts)。
