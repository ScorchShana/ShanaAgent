# Bash 调用审批策略

工具参数校验和路径准备完成后，先检查当前会话对**原始命令字符串**的显式授权。命中后直接执行，命令包含的参数、空白和重定向均须完全相同。授权跨 confirm/auto 有效，即使工作树或文件内容发生变化，也按同一命令复用。权限总则见 [架构 §5](./ShanaAgentArchitecture.md#5-工具系统与权限)。

## 未命中会话授权时的规则

- `confirm` 自动放行可确认的只读调用。
- `auto` 还允许可确认的区内普通写入。区内普通文件可以新建、追加、**覆盖**或截断。覆盖已有文件属于修改，不属于删除；删除指移除文件/目录、清理、删除源文件等等效操作。
- 复制（`cp`）与移动/重命名（`mv`）只要源和最终落点都在区内，即按写入放行，并允许覆盖已有目标。
- 三类操作在 confirm 与 auto 下都询问：①删除、破坏性或仓库/远端状态变更；②执行外部代码、网络访问或泄露凭据等外部副作用；③范围无法确认或未知的命令。
- 递归读取仅下表列出的受限 `grep`/`rg`/`find`/`fd`/`tree`/`du` 形式放行，其他递归命令默认询问；无写入形式的只读命令的单层通配符按下表逐项核对后放行。
- `full` 直接通过审批。会话授权命中或 full 均无需加载解析器。工具参数校验、超时和取消照常生效。

命令分类是审批机制，不是安全沙箱：所有写入目标都经过真实路径校验（符号链接、硬链接、悬空链接、`.git`、路径边界），拟自动执行的调用在启动前复验执行环境与已确定目标；无法排除越界写入或副作用时询问。需要强制工作区边界时应结合运行时文件系统隔离。

## 判定表

| Bash 调用 | 判定条件与示例 | `confirm` | `auto` | `full` |
| --- | --- | --- | --- | --- |
| 无文件目标的只读操作 | 已知命令和参数，如 `pwd`、`printf '%s\n' 'hello'`、`date`、`uname`、`uptime`、`whoami`、`id`、`hostname`、`nproc`、`arch`、`locale`、`cal` | 自动放行 | 自动放行 | 放行 |
| 区内非递归读取 | 实际读取目标都在区内，如 `cat "docs/a b.md"`、`wc -l < input.txt`、`ls docs`、`hexdump a.bin`、`strings a.bin`、`sha512sum a.txt`、`namei out/a.txt` | 自动放行 | 自动放行 | 放行 |
| 只读系统/资源查询 | 如 `df`、`free`、`lsblk`、`lscpu`、`ps`、`pgrep`、`ss`、`netstat`、`pidof`、`pstree`、`which rg`、`command -v git`、`getconf PATH_MAX .`、`du docs`。仅查询选项；带路径操作数的（`du`/`df`/`getconf`/`namei`）须解析到区内；`ps`/`pgrep`/`ss`/`netstat` 输出可能含其他进程的敏感信息，放行即进入模型上下文 | 自动放行 | 自动放行 | 放行 |
| 归档内容查看 | 如 `tar -tf a.tar`、`unzip -l a.zip`、`gzip -l a.gz`。仅列举归档条目，归档文件须在区内；任何创建、解压或删除源参数询问 | 自动放行 | 自动放行 | 放行 |
| 无写入形式只读命令的单层通配符（`ls` 按下一行单独处理） | 如 `cat *.md`、`grep -n TODO docs/*.md`、`head -20 *.txt`、`echo *.md`。仅展开未加引号的 `*`/`?`；模式不得为绝对路径，首个通配符后不得再有 `/`，不得含 `..` 路径段、反斜杠或变量/花括号/波浪号/方括号展开；匹配名不得以 `-` 开头，单个模式匹配数上限 256。分析时按 bash 默认隐藏项规则、大小写不敏感并按任意长度匹配 `?` 的超集展开并记录匹配集合，执行前复验集合；读取文件的命令还须逐项核对真实目标位于区内并符合命令允许的类型，不读取文件的命令只做展开与选项注入检查。无匹配时按 bash 原样传参。仅适用于形式表明确列为只读的命令；含写入参数形式的命令（如 `xxd`/`uniq`/`sed`/`cp`/`mv`）整体不展开，即使本次调用只读；递归/多层、区外前缀和写命令中的通配符询问 | 自动放行 | 自动放行 | 放行 |
| 受限 `rg` 搜索 | 仅安全选项，显式或默认搜索根均在区内；不跟随符号链接、不加载外部配置、不执行预处理命令 | 自动放行 | 自动放行 | 放行 |
| 受限递归 `grep` 搜索 | 如 `grep -r -n TODO src`、`grep -R --include=*.md TODO src test`。仅 `-r`/`-R`（可与 `-n`/`-F`/`-i` 组合）、`--recursive`/`--dereference-recursive`，以及 `--include`/`--exclude`/`--exclude-dir`（可为 `=` 或分离值）；模式必须显式给出，搜索根为显式操作数或递归模式下默认的当前目录，全部须解析到区内普通文件或目录。`-r` 不跟随遍历中发现的符号链接；`-R` 要求每个搜索根下没有符号链接，根自身可指向区内目录。根下特殊文件无论哪种模式都询问。分析时扫描根下条目，执行前复扫；新增符号链接、特殊文件或不可读目录返回路径错误 | 自动放行 | 自动放行 | 放行 |
| 受限 `find`/`fd`/`tree` 只读搜索或列举 | 如 `find src -name '*.ts'`、`find . -type f`、`fd -e ts TODO src`、`tree -L 2 src`。仅导航/测试/打印谓词与安全选项，搜索根须解析到区内。出现 `-exec`/`-execdir`/`-ok`/`-okdir`/`-delete`/`-fprint`/`-fprintf`/`-fls`（`fd` 的 `--exec`/`--delete`/`--exec-batch`、`tree` 的 `-o`/`-H`）等任何执行、写入或删除动作即询问。默认不跟随遍历中发现的符号链接；跟随形式（`find -L`/`-H`、`fd -L`、`tree` 跟随选项）要求每个搜索根下没有符号链接，沿用递归 `grep` 的扫描与执行前复扫规则 | 自动放行 | 自动放行 | 放行 |
| 区内切换工作目录 | 目标是可确认位于区内的现有目录，且同次调用中后续命令的工作目录可以跟踪 | 按只读规则判定 | 自动放行目录切换，后续命令按各自规则判定 | 放行 |
| 区内写入（新建/追加/覆盖/截断/复制/移动/创建目录/受限原地替换） | 如 `mkdir -p out/a`、`touch out/a.txt`、`cat in > out/r.txt`、`printf '%s\n' x >> out/log`、`truncate -s 0 out/a`、`cp -- a.txt out/`、`mv a.txt out/b.txt`、`sed -i '1,5d' a.txt`、`tee -a -- out/log`。**共同条件**：仅 `auto`；所有源与最终落点经真实路径校验在区内、非 `.git`、非符号链接、单硬链接（覆盖已有区内普通文件按修改放行）；目标为已有目录时核对派生落点（`cp`/`mv a.txt out/` → `out/a.txt`）；同一命令/管道内同一路径既读又写询问；启动前复验路径与文件身份。**各命令限制**：`mkdir` 仅 `-p` 且逐级在区内；`sed -i` 仅无备份 `-i`、单文件、数值地址 `p`/`d`、拒 setuid/setgid；`cp`/`mv` 拒 `-R`/`-a`/`--remove-destination`/`--backup`/`-i`/`-f`/`-n`/`-t`/`-u`，`mv` 首版限 file→file、file→dir、dir→不存在或同区改名（源与目标均为已存在目录的合并询问）；`truncate` 仅 `-s 0`；`tee` 仅 `-a` | 询问 | 自动放行 | 放行 |
| 允许的只读 Git 查询 | 仓库范围/历史/引用：`git rev-parse --show-toplevel`、`git ls-files --cached`（及 `--others`/`--modified`/`-z`）、`git status`、`git log`、`git diff`（含 `--cached`）、`git show`、`git blame`、`git shortlog`、`git branch`（仅列出）、`git tag -l`、`git remote -v`、`git ls-tree`、`git describe`、`git for-each-ref`、`git rev-list`、`git merge-base`、`git name-rev`、`git show-ref`、`git cat-file -p`/`-t`/`-s`/`-e`、`git count-objects`、`git reflog show`、`git stash list`，须符合下节的仓库范围与副作用加固条件 | 按只读规则判定 | 自动放行 | 放行 |
| ① 删除、破坏性或仓库/远端状态变更 | 删除：`rm`、`rmdir`、`unlink`、`shred`、`find -delete`、`git clean`；链接/设备：`ln`、`ln -s`、`dd`；Git 写/状态/远端：`git add`、`commit`、`init`、`checkout`、`switch`、`restore`、`reset`、`merge`、`rebase`、`cherry-pick`、`revert`、`branch -d`、`tag -d`、`rm`、`stash`、`push`、`fetch`、`pull`、`clone`、`ls-remote`、`config` 写入、`remote add`、`submodule`，及直接写入 `.git` 路径。无论目标是否位于区内 | 询问 | 询问 | 放行 |
| ② 执行外部代码、网络或泄露敏感信息 | 解释器/构建/包管理/测试：`python`、`node`、`ruby`、`perl`、`bash -c`、`sh -c`、`source`、`eval`、`make`、`cmake`、`ninja`、`gcc`、`tsc`、`npm`、`pnpm`、`yarn`、`pip install`、`pytest`、`ctest`；网络/远程：`curl`、`wget`、`ssh`、`scp`、`ping`；系统级状态变更：`sudo`、`kill`、`pkill`、`chmod`、`chown`、`date -s`、`hostname X`；归档创建/解压/同步：`tar -cf`、`zip`、`tar -xf`、`unzip`、`gzip`、`gunzip`、`rsync`；`sort`（区外临时文件）、`awk`（`system()`/`print > file`）、`jq`（`$ENV`/外部文件）；凭据/环境：`env`、`printenv`、`git config --get`/`--list`（配置可能含 token） | 询问 | 询问 | 放行 |
| ③ 范围无法确认或未知 | 任一真实目标在区外（含区内符号链接指向区外）或为设备/命名管道等特殊文件；绝对/递归/多层通配符、`..` 路径段、反斜杠、区外前缀、变量/花括号/波浪号/方括号展开、含写入形式命令中的通配符、无法跟踪的 `cd`、平台无法解释的路径；未纳入加固的其他 Git 查询；未知命令或选项、执行脚本、未支持的命令替换、语法树 `ERROR`/`MISSING`、分析器异常 | 询问 | 询问 | 放行 |
| 违反硬性安全限制 | 被明确禁止的操作。由路径策略/执行器层强制拒绝，不经普通审批绕过 | 拒绝 | 拒绝 | 拒绝 |

复合命令采用最严格的判定：拒绝 > 询问 > 放行。任一部分需要审批，就在启动 Bash 前询问一次。

## 自动放行的命令形式

下表列出支持的命令和参数形式。可确认只读的形式在 `confirm` 和 `auto` 下自动放行。涉及普通文件写入的形式仅在 `auto` 下自动放行，并应用上表的路径与副作用规则。

| 操作 | 示例 | 放行条件 |
| --- | --- | --- |
| 搜索指定文件 | `grep -nF -- TODO src/main.ts`、`grep -n TODO docs/*.md`、`ls -la \| grep -i optim` | 输入是显式指定的区内普通文件或单层通配符展开后的区内普通文件，或无文件操作数（读 stdin；管道喂入或 EOF）。`--include`/`--exclude`/`--exclude-dir` 仅作文件名过滤；递归搜索按后文受限递归 `grep` 形式放行；`rg` 仅按后文受限 `rg` 形式放行 |
| 受限 `rg` 搜索 | `rg -n -i TODO src`、`rg -g '*.ts' -- TODO src` | 仅安全输出/匹配选项与 `-g`/`-t`/`-T`/计数/上下文/深度/颜色选项；拒绝 `--pre`、`--hostname-bin`、`--pager`、`-L`/`--follow`、`--hidden`、`--no-ignore`、`-f`、`--config` 等。模式必须显式给出，搜索根为显式操作数或当前目录，全部须解析到区内普通文件或目录；`-` 表示 stdin。`RIPGREP_CONFIG_PATH` 非空时整次询问。命令可解析到任意工作区外的 `rg`/`rg.exe`，工作区内同名可执行文件仍询问 |
| 受限 `find`/`fd`/`tree` 搜索或列举 | `find src -type f -name '*.ts'`、`find . -maxdepth 2 -name TODO`、`fd -e ts TODO src`、`tree -L 2 -a src` | 仅导航（`-maxdepth`/`-mindepth`/`-path`、`tree -L`）、测试（`-name`/`-iname`/`-type`/`-size`/`-newer` 等）、打印（`-print`/`-print0`）谓词与 `fd`/`tree` 的安全选项；搜索根须解析到区内。出现 `-exec`/`-execdir`/`-ok`/`-okdir`/`-delete`/`-fprint`/`-fprintf`/`-fls` 之外的动作，或 `fd --exec`/`--delete`、`tree -o`（写文件）/`-H` 即询问。符号链接跟随沿用递归 `grep` 规则 |
| 通配符列名 | `ls *.md`、`ls docs/*`、`ls .*` | 仅 `ls`（`-R`/`-L`/`-H` 等选项仍询问）。只校验首个通配符前的字面前缀目录（无前缀则当前目录）位于区内，首个通配符之后不得再出现 `/`；不逐匹配展开，匹配项是指向区外的符号链接时也放行（`ls` 只读链接本体）。前缀目录存在任何 `-` 开头目录项即询问（防裸 `*` 匹配出 `-R`/`-L` 选项注入），启动前复验同款检查，残余窗口与既有符号链接声明同级。`{}`/`~`/`$`/`[]`/`..`、区外前缀（如 `ls ../*`）询问；空匹配放行（bash 原样传参、ls 报错无副作用） |
| 比较文件 | `diff -u a.txt b.txt`、`cmp a.bin b.bin` | 两个目标都是区内普通文件 |
| 校验文件和检查类型 | `sha256sum -- a.txt`、`md5sum a.txt`、`sha1sum a.txt`、`sha384sum a.txt`、`sha512sum a.txt`、`b2sum a.txt`、`cksum a.txt`、`test -f a.txt` | 核对实际目标位于区内。`test -f` 可检查路径已知但文件尚不存在的目标；校验和命令可无文件或使用 `-` 读 stdin |
| 文件信息与编码 | `file a.txt`、`stat -c %s a.txt`、`realpath a.txt`、`readlink a.txt`、`namei out/a.txt`、`od -An -tx1 a.txt`、`xxd a.txt`、`hexdump -C a.bin`、`strings a.bin`、`base64 -d a.txt` | 仅支持表中明确选项；所有路径目标须解析到区内。`file` 拒绝 `-m`/`-C`，`stat` 拒绝 `-L`，`readlink` 拒绝 `-f`，`xxd` 拒绝 `-r`，第二个文件操作数按写入处理并核对输出目标（区内、`.git`、硬链接、同路径读写冲突同样适用），`-` 表示 stdin/stdout；`strings`/`hexdump`/`namei` 仅只读选项；`MAGIC` 非空时整次询问 |
| 处理文本 | `cut -d , -f 1 data.csv`、`tr -d '\r' < input.txt`、`uniq input.txt`、`head -n 5 a.txt`、`head -20 a.txt`、`tail -n +2 a.txt`、`nl -ba a.txt`、`tac a.txt`、`fold -w 80 a.txt`、`fmt -w 80 a.txt`、`paste -d , a.txt b.txt`、`comm a.txt b.txt`、`join a.txt b.txt` | 仅支持明确识别的参数。`uniq` 带第二个文件操作数时按写入处理，并核对输出目标。`head`/`tail` 只收分离的 `-n N`/`-c N`（`+N` 允许）、合并 `-n5`/`-c5`、legacy `-5` 与区内文件，可无文件（读 stdin）；`-f`/`--follow` 族及其他选项询问。`nl` 仅 `-ba`；`fold`/`fmt` 仅分离 `-w N`，`fold` 另收 `-s`；`paste` 仅 `-d` 单字符或 `\t`/`\n` 与 `-s`；`comm` 仅 `-1`/`-2`/`-3` 的组合；`join` 仅两个文件。`-` 可表示 stdin |
| 字符串与数字 | `basename docs/a.md`、`dirname docs/a.md`、`seq 1 5` | 不访问文件系统。`basename`/`dirname` 仅字面量操作数；`seq` 仅 1–3 个整数参数 |
| 只读系统/资源查询 | `date`、`uname -a`、`uptime`、`id`、`hostname`、`nproc`、`arch`、`locale`、`cal`、`df -h`、`free`、`lsblk`、`lscpu`、`ps`、`pgrep -l node`、`pidof node`、`pstree`、`ss -ltn`、`netstat -ltn`、`which rg`、`command -v git`、`getconf PATH_MAX .`、`du -sh docs` | 仅查询选项，拒绝任何设置/写入形式（`date -s`、`hostname X` 等）与带间隔参数的循环形式（如 `vmstat 1`）。带路径操作数的 `du`/`df`/`getconf`/`namei` 须解析到区内；`du` 默认不跟随符号链接，`-L`/`-H`/`--dereference` 询问。`ps`/`pgrep`/`ss`/`netstat` 输出可能含其他进程命令行/端口等敏感信息，放行即进入模型上下文 |
| 归档内容查看 | `tar -tf a.tar`、`tar -tzf a.tgz`、`unzip -l a.zip`、`gzip -l a.gz` | 仅列举模式（`tar -t`、`unzip -l`、`gzip -l`），归档文件须在区内；任何 `-c`/`-x`/`-r`/`-d`、解压或删除源参数询问 |
| `sed` 输出 | `sed -n '1,5p' a.txt`、`sed '1,5d' a.txt` | 脚本仅允许可选数值地址（`N` 或 `N,M`）后接 `p` 或 `d`；可无文件或使用 `-` 读 stdin。拒绝 `-e`、`-f`、`s///`、`e`/`w`/`r` 等命令与标志 |
| 区内写入 | `mkdir -p out/a`、`touch out/a.txt`、`cat in > out/r.txt`、`truncate -s 0 out/a`、`cp -- a.txt out/`、`mv a.txt out/b.txt`、`printf '%s\n' x \| tee -a -- out/log`、`sed -i '1,5d' a.txt` | 仅 `auto`，应用判定表「区内写入」行的共同条件与各命令限制。`sed -i` 额外复验最终目标的真实路径、文件类型、设备/inode、mode 与硬链接数；GNU sed 仍可能通过同目录临时文件加 rename 完成替换，崩溃时可能遗留临时文件，ACL/xattr 保留由 sed 实现决定 |

`sort`、`awk`、`jq` 仍询问：`sort` 即使省略 `-o`，较大输入也可能写入区外临时文件；`awk` 可在程序内 `system()` 或 `print > file`；`jq` 可读取 `$ENV` 与外部文件。归档创建（`tar -cf`/`zip`）与解压（`tar -xf`/`unzip`/`gzip`/`gunzip`）、`rsync` 因递归读写、路径穿越、删除源或远端访问询问。见 [GNU Coreutils 手册](https://www.gnu.org/software/coreutils/manual/coreutils.html)。

### 同路径读写冲突与 `.git` 别名

- analyzer 记录每个路径的读写效果及所属命令/管道。同一命令内（含重定向）或同一管道内，如果同一真实路径既读又写，整次调用询问，例如 `cat a.txt > a.txt`、`cat a.txt \| tee a.txt`、`cp a.txt a.txt`、`mv a.txt a.txt`、`sed -i '1,5d' a.txt > a.txt`。不同顺序命令之间的读写分别判定，`printf '%s\n' x > a.txt && cat a.txt` 与 `cat a.txt; printf '%s\n' x > a.txt` 不触发该冲突。
- 写入目标同时按词法绝对路径和真实路径拒绝任一分量为 `.git` 的路径。因此 `.git` 若是指向区内目录的符号链接/junction，经 `.git/...` 写入仍然询问。

### `auto` 下的目录切换与 Git 查询

| 命令形式 | 自动放行条件 |
| --- | --- |
| `cd -- ./docs` | 字面量目标按 Bash 的路径规则解析为区内现有目录。`cd -- ./docs && wc -l guide.md` 中的 `guide.md` 以切换后的目录为基准核对。无法确定后续命令的工作目录时，整次调用询问。`;` 顺序链（如 `ls docs; wc -l docs/guide.md`）各段按各自规则判定，但 `;` 不保证前段成功，任何含 `cd` 的 `;` 链整次询问 |
| `cd /d/ws && cat a.txt`、`cat D:/ws/a.txt` | Windows 接受工作区内绝对路径的两种字面量形式：原生盘符 `D:/…` 与 Git Bash 的 MSYS 盘符 `/d/…`（仅正斜杠）。归一化后与相对路径走同一套真实目标、`.git`、硬链接和执行前复验规则；启动前用 Git Bash 的 `cygpath -am` 复核 `/d` 的挂载映射，不一致仍询问。盘符相对 `D:x`、UNC、反斜杠形式、盘符后冒号（NTFS ADS）、保留设备名和绝对通配符不自动放行 |
| `git rev-parse --show-toplevel` | 实际工作树根目录和 Git 元数据目录均在工作区内 |
| `git ls-files --cached`/`--others`/`--modified`/`-z` | 实际工作树根目录、Git 元数据目录和所用索引均在工作区内；强制 `GIT_OPTIONAL_LOCKS=0` |
| `git status` | 强制 `GIT_OPTIONAL_LOCKS=0` 避免写回索引；工作树与 Git 元数据目录均在区内 |
| `git log`、`git show`、`git diff`（含 `--cached`）、`git blame`、`git shortlog` | 强制 `--no-pager`、`--no-ext-diff`、`--no-textconv`，禁用 pager/外部 diff/textconv/fsmonitor/别名/promisor 懒加载；工作树与 Git 元数据目录均在区内 |
| `git branch`（仅列出）、`git tag -l`、`git remote -v`、`git ls-tree`、`git describe`、`git for-each-ref`、`git rev-list`、`git merge-base`、`git name-rev`、`git show-ref`、`git cat-file -p`/`-t`/`-s`/`-e`、`git count-objects`、`git reflog show`、`git stash list` | 强制 `--no-pager`；只读本地对象/引用，不触发外部转换、文件系统监视器或远程获取；工作树与 Git 元数据目录均在区内 |

Git 查询核对真实工作树、工作树专属 Git 目录和公共元数据目录，并只允许可信 Git 可执行文件与已确认安全的配置。列出索引时还核对实际索引（含 `GIT_INDEX_FILE`）和 split index 引用的共享文件；共享索引在区内且无其他硬链接时，auto 允许 Git 更新时间戳，confirm 询问。`log`/`show`/`diff`/`blame`/`shortlog` 必须阻断可触发外部 pager、外部 diff、textconv、文件系统监视器、别名或隐式远程获取的配置，无法控制这些副作用时询问；`cat-file` 默认不加 `--textconv`/`--filters`。`git config --get`/`--list` 不自动放行（配置可能含凭据），归入判定表 ② 类。分析和复验均只读检查索引；超出分析大小预算、配置或索引格式无法确认时询问。查询行为见 [git-rev-parse](https://git-scm.com/docs/git-rev-parse)、[git-ls-files](https://git-scm.com/docs/git-ls-files)、[git-diff](https://git-scm.com/docs/git-diff)。

## 整次调用的判定顺序

1. 授权未命中且模式需要分析时，按需加载 `tree-sitter-bash`，解析整条原始命令。解析失败、缺失节点、未知语法或不支持的展开均询问。
2. 合并各段命令和重定向的效果。任一部分需要审批，就在启动 Bash 前询问一次。例如 `cat input.txt && git fetch` 需在读取文件前询问；`cat input.txt \| wc -l` 的两段都可确认只读时即可放行；`;` 顺序链同理逐段判定（末尾悬空分号询问）。
3. 每个目标按实际效果核对。`cat input.txt > out/result.txt` 同时读写。管道或条件列表中的目录变化必须能跟踪，`cd -- ./docs && wc -l guide.md` 从 docs 解析 guide.md。
4. 「允许一次」仅批准当前调用。「本会话允许」记录完整原始命令。自动分析放行的调用在启动前复验执行环境及已确定的目标；通配符调用同时复验展开集合，读取文件的命令还复验每个匹配目标，集合或目标变化返回路径错误。

## 实际路径的判定

- 从 Bash 实际使用的工作目录出发，检查路径参数和重定向目标。`cp input.txt out/`、`mv input.txt out/` 的最终写入目标是 `out/input.txt`。`echo '$HOME'` 的参数是字面文本，`cat "$HOME/a.txt"` 的参数是动态文件路径。
- 已有目标核对真实路径和文件类型。新建目标从最近的现存父目录向下核对。覆盖已有区内普通文件按修改处理：核对真实路径、非符号链接、单硬链接、非 `.git`，但允许目标已存在。拟自动执行的调用在启动前复验已确定的路径。只读通配符在分析时展开匹配：读取文件的命令逐项核对匹配目标，其他命令只核对展开集合与选项注入；执行前复验同一匹配集合，读取文件的命令并复验每个目标。匹配名以 `-` 开头或数量超过 256 时询问，集合或目标变化返回路径错误。写入目标同时按词法路径和真实路径拒绝 `.git`，防止 `.git` 符号链接/junction 指向区内目录后绕过检查。
- `grep -r`/`find`/`fd`/`tree`/`du` 默认不跟随遍历中发现的符号链接，因此根目录内后续新增的符号链接不会被递归读取；跟随形式（`grep -R`、`find -L`/`-H`、`fd -L`、`du -L`/`-H`）在分析时扫描根下条目并要求无符号链接，启动前复扫，根自身可指向区内目录。复扫与执行间仍可能插入符号链接或特殊文件，残余窗口与既有 TOCTOU 声明同级。`rg` 只复验搜索根；默认不跟随符号链接。`rg` 仍可能读取全局或父级 `.gitignore`、工作区内 `.ignore`/`.gitignore` 及其符号链接目标作为忽略元数据；当前不输出这些文件的内容，也不把该元数据读取纳入路径复验，这是受限 `rg` 的已知残余边界。`sed -i`、`cp`、`mv` 额外复验最终目标的文件身份与硬链接数，但复验与执行间仍可能发生并发修改，临时文件/rename 的残余窗口与既有 TOCTOU 声明同级。
- bash 写入不保留旧内容快照：auto 下 `cp`/`mv`/`sed -i`/`>`/`truncate` 覆盖已有文件时，旧内容无产品内撤销。覆盖按修改放行是已确认的策略选择。
- Windows 使用 Git Bash，Linux/WSL 使用系统 Bash。优先覆盖含义明确的字面量相对路径；Windows 另接受工作区内 `D:/…`（原生盘符）与 `/d/…`（MSYS 盘符）两种绝对形式，分析阶段归一化为原生路径，启动前用 `cygpath -am` 确认 MSYS 前缀的挂载映射。其他绝对路径仅在可以按同一平台的 Bash 语义确认真实目标时，才适用相同的区内规则。文件工具（read/glob/grep/write/edit/view_image）共用默认 `X: ↔ /x` 词法映射接受 `/d/…`，但不在启动前调用 `cygpath`；自定义挂载下可能与实际 Git Bash 映射不一致，这是已接受的差异。

命令与选项的具体识别范围见 [`src/security/bash-policy.ts`](./src/security/bash-policy.ts)，Git 范围核验见 [`src/security/bash-git-policy.ts`](./src/security/bash-git-policy.ts)。

## 实现状态

本文档为 bash-policy 重构后的目标契约，按「文档先行」推进，以下放行项尚未落地代码，仍会询问，后续切片实现：

- 区内移动/重命名 `mv`（含覆盖）。
- 只读系统/资源查询：`date`、`uname`、`uptime`、`id`、`hostname`、`nproc`、`arch`、`locale`、`cal`、`df`、`free`、`lsblk`、`lscpu`、`ps`、`pgrep`、`pidof`、`pstree`、`ss`、`netstat`、`which`、`command -v`、`getconf`、`du`。
- 文件信息/编码扩展：`sha384sum`、`sha512sum`、`b2sum`、`hexdump`、`strings`、`namei`。
- 归档内容查看：`tar -tf`、`unzip -l`、`gzip -l`。
- 受限 `find`/`fd`/`tree` 只读搜索或列举。
- 只读 Git 查询扩展：`git status`、`git log`、`git show`、`git diff`（含 `--cached`）、`git blame`、`git shortlog`、`git branch`（列出）、`git tag -l`、`git remote -v`、`git ls-tree`、`git describe`、`git for-each-ref`、`git rev-list`、`git merge-base`、`git name-rev`、`git show-ref`、`git cat-file -p`/`-t`/`-s`/`-e`、`git count-objects`、`git reflog show`、`git stash list`、`git ls-files --others`/`--modified`/`-z`。

已实现并生效：既有只读命令集（含 `md5sum`/`sha1sum`/`sha256sum`/`cksum`/`od`/`xxd`/`base64`/`file`/`stat`/`realpath`/`readlink` 等）、区内 `cp`（含覆盖）、`sed -i`、`tee`/`truncate`/`touch`/`mkdir`/重定向写入、`git rev-parse --show-toplevel` 与 `git ls-files --cached`。
