# OpenHarnessWeb 逐轮任务卡·下篇 v1.0（R31～R50）

编制日期：2026-11-30。执行假设：使用 **gpt-sol 6.1 max，每轮 1.5 小时，共 50 轮／75 小时**。本篇承接[逐轮任务卡·上篇](OpenHarnessWeb-逐轮任务卡-v1.0.md)；整体顺序及门槛见[多轮开发总计划](OpenHarnessWeb-多轮开发总计划-v1.0.md)，需求及证据索引见[需求覆盖与验收矩阵](OpenHarnessWeb-需求覆盖与验收矩阵-v1.0.md)。本篇列出其中 R31～R50 共 20 轮。

所有任务初始状态均为**未开始**，所有验收均为 **NOT_RUN**；这是制定时的初始化说明，当前状态以 `doc/dev-progress/` 为准，不据此重置已完成轮次。文中路径均是相对于当前仓库根目录的**建议交付位置**，不表示代码、测试、工具或报告当前已经存在；实施中可调整模块内部路径并同步矩阵，但用户指定的 `doc/dev-progress/`、`doc/dev-log/dev-{YYYYMMDD}.md`、`prompt/QA-log/`、`test/` 和 `dist/` 为固定保存位置。先读项目 [AGENTS.md](../../AGENTS.md)，每日过程和专题报告追加到 `doc/dev-log/dev-{YYYYMMDD}.md` 单文件，问答 `.clog` 包含提问时间/原文、可见分析、正式回答与逐文件增删；分支有具体冲突先询问，不自动操作分支或暂存/提交/推送，收尾只生成可复制的 Git title/description。每轮统一时间盒：**10 分钟阅读，55 分钟实现，20 分钟验证，5 分钟交接**。各轮都应增量补充自动化测试和证据；最后三轮运行此前已形成的脚本及补齐证据，不从零编写整套 E2E。

50 轮是用户确定的实际开发预算，不是吞吐保证；**不额外叠加编号缓冲，不删减首版硬要求**。无法完成时，在剩余 50 轮内重排并记录 PARTIAL／BLOCKED_TECH／NOT_RUN，依赖未通过的能力不得放行；预算结束仍未达标则如实交付未完成项。G1＝R10、G2＝R30、G3＝R47、G4＝R50，均须依据实际证据裁定。

排程安排 R01～R04 即交付可运行的 Vue／Fastify 工作台、真实 Web 认证与会话持久化、明确标识为演示 Adapter 的早期消息流，以及测试区基础网盘；R06 计划在受限 Linux 测试身份下形成真实 Codex 文本闭环 G2a；所有这些能力仍须按对应轮次实施验证。R05～R10 补齐协议和强隔离门槛 G1，R11～R23 完善生产服务，R24～R30 补强既有界面、虚拟化和多用户联调并裁定 G2，不表示到 R30 才开始前端。本篇继续补齐完整能力，早期演示不能冒充原生、安全已验收或可生产发布。性能预算以总计划约定及 R29 留痕的测试机器／固定数据集为准，不按结果倒改阈值。后端固定 Node.js／TypeScript／Fastify，前端 Vue 3／TypeScript／PrimeVue／Tailwind CSS。协议、认证、沙盒、上传、审批变更均先读真实基线、Schema、RPC allowlist 和安全不变量；不得修改官方 Codex CLI、App Server 或沙盒实现，不直接改写官方认证、Thread、rollout 和索引。允许官方程序通过正常官方流程更新自己的状态。真实 Linux 门槛不能用 Windows 或 Mock 结果替代。

## 文件、预览与会话扩展（R31～R41）

### R31｜fileId 与可靠流式上传

- **前置**：R02、R09、R10、R11、R12、R14、R23、R30；复用 FD 安全寻址、归属授权、配额和 Gateway→Worker 文件流基础。
- **本轮工作**：补全 fileId 的 owner／session／zone／哈希／版本及原子状态；将既有上传入口扩展为 inbox 分块流、完整性提交、缺块续传、取消和过期清理，统一配额预占／释放及幂等完成。
- **交付物**：建议 `apps/gateway/src/files/file-registry.ts`、`services/worker/src/uploads/upload-service.ts`、`test/files/upload-state.test.ts`、`doc/dev-log/dev-{YYYYMMDD}.md`；交接记录大文件内存与断流样本。
- **验收**：固定哈希多块文件可断流续传并只提交一次；错误哈希、越界块号、已取消／过期对象、跨 UID／session 和相同哈希串用全部拒绝，失败释放配额且半成品不可用；Gateway 内存不随总文件大小线性增长，清理仅触及登记的 inbox 暂存对象。

### R32｜workspace 文件操作与编辑冲突

- **前置**：R09、R10、R23、R31。
- **本轮工作**：补全 workspace 文件树、搜索、新建、移动、重命名、删除及文本条件保存；以版本／ETag 处理 Web 多标签及 Codex 同时改写，明确重名、编码、大小和删除行为。
- **交付物**：建议 `services/worker/src/workspace/workspace-service.ts`、`apps/gateway/src/workspace/workspace-routes.ts`、`test/files/workspace-crud-conflict.test.ts`、`doc/dev-log/dev-{YYYYMMDD}.md`。
- **验收**：多层目录完成搜索和增删改查后磁盘／索引一致，合法 ETag 保存成功；旧 ETag 在另一标签或 Codex 更新后返回冲突且保留较新内容；跨界路径、根目录删除、链接竞态、shared 编辑、二进制／超限文本均拒绝，workspace 不按闲置时间自动清理。

### R33｜批次上传界面与消息附件

- **前置**：R06、R17、R18、R25、R30、R31、R32。
- **本轮工作**：接通原生目录、拖放、多文件批次及续传／取消界面；消息只提交 `sessionId + fileId[]`，由 Worker 按冻结版 Codex 输入能力受控适配，必要时安置至当前 workspace 输入区。
- **交付物**：建议 `apps/web/src/features/files/UploadPanel.vue`、`apps/gateway/src/turns/attachment-adapter.ts`、`test/browser/upload-attachments.spec.ts`、`test/adapter/attachment-input.linux.test.ts`。
- **验收**：嵌套目录和多文件上传显示逐项状态，明确覆盖／跳过／重命名后可直接随消息使用，成员无需复制服务器路径；逐项及批次深度／数量／总量超限、伪造相对路径、过期或跨会话 fileId 均失败；手机文件选择有降级路径，原生 turn 不接收浏览器自报任意绝对路径。

### R34｜下载、目录打包与 shared 交付

- **前置**：R09、R10、R26、R31、R32、R33。
- **本轮工作**：复用文件流提供鉴权单文件／目录打包下载和 Range；由可信 Worker 将合法任务产物复制／归档至 shared 多层目录并关联回答，workspace 普通下载不必经过 shared。
- **交付物**：建议 `services/worker/src/files/download-service.ts`、`services/worker/src/artifacts/delivery-service.ts`、`apps/web/src/features/chat/AttachmentCard.vue`、`test/files/download-delivery.test.ts`。
- **验收**：文件哈希、合法字节区间、目录包及消息附件位置正确，断流释放资源；非法 Range、跨会话 ID、打包链接跨界和任意绝对路径引用不能变成下载能力；成员不能上传／在线编辑 shared，任务工具不能直接写 shared，未知类型用 attachment／nosniff，直接 workspace 下载可用。

### R35｜安全 ZIP 检查与 FD 级解压

- **前置**：R04、R09、R10、R31、R32；复用已有文件入口和已验证安全寻址层，ZIP 依赖须先做样本与限额核对，不能用 realpath 后按字符串写入代替 FD 边界。
- **本轮工作**：完成 ZIP 条目与资源检查，在 inbox 专属暂存区受限展开，复核实际数量／大小及 workspace 目标 FD 后按明确冲突策略提交；仅用户明确请求才解压，不提供包内在线浏览。
- **交付物**：建议 `services/worker/src/archives/zip-import.ts`、`test/fixtures/archives/`、`test/files/zip-security.linux.test.ts`、`doc/dev-log/dev-{YYYYMMDD}.md`。
- **验收**：合法多层 ZIP 仅写入指定 workspace 相对目标且去除执行权限；绝对路径、`..`、NUL、异常名称、重复条目、链接／特殊文件、bomb 和数量／深度／展开量超限全部拒绝；目标替换竞态、磁盘满及取消不越界、不覆盖未授权文件、不登记半成品，真实 Linux 未跑记 NOT_RUN。

### R36｜完整网盘界面与交付物分区

- **前置**：R30、R31、R32、R33、R34、R35。
- **本轮工作**：整合 workspace 树／搜索／操作菜单、编辑器、批次上传、安全解压、直接下载及 shared 只读附件展示，统一桌面停靠面板与移动抽屉，复用已评估的文本编辑公共组件。
- **交付物**：建议 `apps/web/src/features/files/WorkspacePanel.vue`、`apps/web/src/features/files/TextEditor.vue`、`test/browser/workspace-flow.spec.ts`、`doc/dev-log/dev-{YYYYMMDD}.md`。
- **验收**：从空会话完成上传→新建→移动→编辑→下载→删除，刷新／换设备保持一致；冲突、配额和权限错误可理解且不静默覆盖；切换会话取消旧异步结果，shared 无任意写／编辑入口，成员界面不要求操作 UID、SSH 或服务器路径。

### R37｜基础预览与高风险内容策略

- **前置**：R04、R29、R30、R34、R36。
- **本轮工作**：复用既有文件展示基础与公共控件，接通文本／代码、位图、PDF 分页与可支持编码的音视频预览，按需加载并限制资源；HTML／SVG 仅转义源码，ZIP 仅元信息，未知文件仅安全下载。
- **交付物**：建议 `apps/web/src/features/preview/PreviewHost.vue`、`apps/web/src/features/preview/preview-policy.ts`、`test/browser/basic-preview-policy.spec.ts`、`doc/dev-log/dev-{YYYYMMDD}.md`。
- **验收**：TXT／MD／JSON／YAML／CSV／代码、PNG／JPEG／WebP／GIF、多页 PDF 和支持编码的媒体样本可查看／播放与 Range 跳转；超限、损坏及不支持编码有受控结果；恶意 HTML／SVG／Markdown 无脚本或外链执行、无活页面／iframe，ZIP 无包内列表，跨会话／撤销后预览及缓存访问失败。

### R38｜受限 Office 预览与 Word 两种格式

- **前置**：R07、R10、R12、R34、R37；先核对可信转换依赖的来源、版本、许可及最小样本，复用公共预览壳；未验证依赖不可假定支持全部 Office 格式。
- **本轮工作**：将已通过最小样本的转换链路接入受限后台内部预览服务，隔离进程／临时目录／网络与 CPU／内存／超时，以会话和文件版本缓存；接通 DOC／DOCX 只读页面，不提供成员单独转换工具。
- **交付物**：建议 `apps/preview-worker/src/office/conversion-service.ts`、`deploy/systemd/openhw-preview-worker.service`、`test/preview/word-isolation.linux.test.ts`、`doc/dev-log/dev-{YYYYMMDD}.md`。
- **验收**：DOC 和 DOCX 的中文、表格、图片和多页固定样本在线可看，代表页面与源文件核对；宏／外链不触发宿主执行或联网，损坏／加密／超限文件受控失败；跨会话相同哈希不能读取缓存，转换异常不暴露临时目录且不影响其他 UID，下载不能充当预览通过证据。

### R39｜演示与表格格式补齐

- **前置**：R37、R38；复用同一受限转换／缓存链路和公共预览壳。
- **本轮工作**：接通 PPT／PPTX 按页查看和 XLS／XLSX 只读表格或分页表示，明确工作表／页序／范围和静态展示范围；补齐全部六种 Office 格式的固定样本证据。
- **交付物**：建议 `apps/web/src/features/preview/SlidesPreview.vue`、`apps/web/src/features/preview/SpreadsheetPreview.vue`、`test/preview/office-matrix.linux.test.ts`、`doc/dev-log/dev-{YYYYMMDD}.md`。
- **验收**：PPT／PPTX 中文图片多页、XLS／XLSX 多工作表／合并格／格式样本均可在线查看，代表页、顺序和数据位置正确；公式／外链不触发命令或网络，超大与损坏文件受配额控制；六格式各自有 PASS／FAIL 证据，未支持项不得隐藏为“仅下载”，移动端翻页和撤销鉴权有效。

### R40｜规则技能仓库与会话生效

- **前置**：R06、R08、R10、R17、R18、R31、R33。
- **本轮工作**：完成 `rules/`、`skills/` 上传分类、版本、审核与启停视图，按用户意图和管理员上限请求生效，并依冻结版官方机制映射当前会话作用域／生效点；提交、发现、授权与实际加载分开记录。
- **交付物**：建议 `services/worker/src/extensions/extension-store.ts`、`packages/codex-adapter/src/extension-adapter.ts`、`apps/web/src/features/extensions/ExtensionPanel.vue`、`test/extensions/extension-state.linux.test.ts`。
- **验收**：规则／技能均可提交、查看、审核、启停，上传后默认未生效，运行中变更准确显示实际生效时点；未审核、跨会话、畸形结构、任意 MCP 注册和官方全局目录写入失败；不将私有技能注册成全 UID 进程级 extraRoots，不让脚本因上传或启用自动获得执行权。

### R41｜管理员指导与技能跨会话门槛

- **前置**：R06、R07、R08、R09、R10、R40。
- **本轮工作**：落实平台全局及每 UID 管理员受控指导文件，验证固定版本的官方发现层级／作用域；集中验证规则技能加载、进程缓存污染、脚本执行路径及 MCP 限制，失败阻断相关能力。
- **交付物**：建议 `apps/gateway/src/admin/guidance-service.ts`、`config/guidance/`、`test/security/extensions-guidance.linux.test.ts`、`doc/dev-log/dev-{YYYYMMDD}.md`，更新安全不变量和兼容矩阵。
- **验收**：不同 UID 定制指导互不影响，成员不能改写管理员指导或 App Server 配置，用户规则不能扩大 OS／策略边界；同 UID 双会话并发启停不串技能；安全编辑阻断技能直接／Bash／Python／Node／source／间接执行，受控执行仍拒绝凭据及其他会话读取，未跑真实加载／负向测试不得判通过。

## 后台、兼容性与安装（R42～R47）

### R42｜后台身份、认证、策略与配额界面

- **前置**：R02、R11、R12、R13、R14、R17、R24、R30；本轮沿用R02已建立的独立域名后台及前段管理服务，不重做身份和认证底座，不是后台首次开发。
- **本轮工作**：接入 Web 用户启停、UID 绑定／创建、实例状态、管理员原生登录／失效重登／重绑、clientInfo.name 双重解锁、模型能力策略及资源配额界面，在独立后台统一管理员导航和错误反馈，不能回装到成员前台。
- **交付物**：建议 `apps/admin/src/features/UsersPage.vue`、`apps/admin/src/features/AccountsPage.vue`、`apps/admin/src/features/PoliciesPage.vue`、`test/browser/admin-settings.spec.ts`。
- **验收**：管理员完成测试成员建立与认证维护、策略和配额修改；首次成功 OpenAI 登录后客户端名锁定，两次明确确认才解锁修改并留痕；普通成员及伪造角色请求均失败，取消任一步确认不改值，认证秘密不持久进入 DB／日志，日常管理员任务也不以 root 执行 Codex。

### R43｜全员聊天、风险审计与任务干预

- **前置**：R11、R14、R18、R19、R20、R22、R27、R30、R42。
- **本轮工作**：在独立后台提供仅管理员授权的所有成员聊天与风险查询、全局队列／资源／错误诊断和受控取消／中断／重试，记录管理员查看聊天及管理操作，复用既有任务／审批状态机。
- **交付物**：建议 `apps/gateway/src/admin/audit-routes.ts`、`apps/admin/src/features/AuditPage.vue`、`apps/admin/src/features/DiagnosticsPage.vue`、`test/security/admin-operations.test.ts`。
- **验收**：获授权管理员能读两名成员完整聊天并定位任务／审批，查看行为可追溯；普通成员、停用管理员和越权筛选均被拒绝；并发干预只结算一次，不产生任意 Shell 或扩大权限，Token 与完整私聊不扩散到普通应用日志／第三方遥测，异常有明确管理员处置动作。

### R44｜基线采集、漂移和兼容 runner

- **前置**：R05、R06、R10、R17、R19、R22、R41、R42；已有真实 Schema／Fixtures／安全测试和 allowlist。
- **本轮工作**：将既有采集与测试收敛为工具，核验实际二进制路径／SHA、Schema 和策略／服务指纹；比较版本、必填字段、枚举、事件／审批及安全默认值，编排 Fixtures 和真实负向脚本，新增危险入口默认拒绝。
- **交付物**：建议 `scripts/codex-baseline-capture.ts`、`test/compat/codex-compat-check.ts`、`apps/gateway/src/compat/runtime-verifier.ts`、`docs/compat/codex/diffs/`、`doc/dev-log/dev-{YYYYMMDD}.md`。
- **验收**：重复采集可对账，源码基线／运行副本／实际进程漂移可告警并阻断新任务；已知字段与读取默认值变化被报告，同结构但行为变宽由真实测试判失败；缺字段／跳过测试保持 PENDING_VERIFICATION 或 NOT_RUN，未知高危 RPC 不自动放行，不能只凭版本号或文本 Diff 声称兼容。

### R45｜候选版隔离与原生数据兼容回归

- **前置**：R10、R13、R15、R16、R19、R41、R44。
- **本轮工作**：在独立版本目录、测试 UID／CODEX_HOME／workspace 安装候选并运行已有兼容 runner，核对设备码／模型／审批／线程恢复及数据格式影响；生产与主人既有环境保持独立。
- **交付物**：建议 `test/compat/helpers/codex-candidate-prepare.ts`、`test/compat/candidate-regression.linux.test.ts`、`docs/compat/codex/compatibility-matrix.md`、`doc/dev-log/dev-{YYYYMMDD}.md`。
- **验收**：旧版与候选并存，进程 exe 哈希与各自 Schema 一致，候选只使用测试状态且不复制生产 Token；双 UID／同 UID 双会话、审批和安全负向全部运行，失败标 BLOCKED_INCOMPATIBLE；旧 Thread 能否由旧版重新读取有实证，无法证明格式回退安全时明确阻断自动回滚，不覆盖原二进制或直接修改原生 JSONL。

### R46｜最终安装包、真实预检与备份恢复

- **前置**：R07、R09、R10、R12、R20、R22、R39、R41、R43、R45。
- **本轮工作**：把已有服务／安全配置打包到 `dist/`，形成前后台双域名HTTPS反向代理与独立应用构建的Linux systemd／TLS安装交付，复验两站页面/API暴露及Cookie/Origin/CSRF/管理员鉴权边界；复用 POC 预检并覆盖新增 UID／内核或策略变化；执行 SQLite／WAL、事件、配置及 workspace 一致备份和恢复，增量加入安装与恢复失败注入脚本。
- **交付物**：建议 `scripts/package-release.ts`、`scripts/openhw-preflight.ts`、`scripts/openhw-backup.ts`、`scripts/openhw-restore-check.ts`、`deploy/systemd/`、`deploy/proxy/`、`test/install/package-recovery.linux.test.ts`。
- **验收**：干净 Linux 从最终包而非开发服务器启动 UI／API／Worker／转换器，Gateway 非 root 且无成员 HOME ACL，实际受限 UID 的 bwrap／seccomp／编译有效；预检失败拒绝新任务、不改全局安全参数或回退全访问；备份恢复后 session／thread 映射、事件水位和文件哈希一致，DB／WAL／缺段故障明确拒绝不一致恢复，原生数据只以官方允许的保密只读方式备份并经官方流程验证。

### R47｜版本切换、回滚与卸载门槛 G3

- **前置**：R43、R44、R45、R46。
- **本轮工作**：完成拒绝新任务、排空／有序中断、受控版本指针切换和服务重启；先测试 UID 灰度，核验全 UID 一致性；加入数据兼容判断后的保守回滚／卸载及失败样本，裁定功能齐备门槛 G3。
- **交付物**：建议 `scripts/openhw-switch-version.ts`、`scripts/openhw-rollback.ts`、`scripts/openhw-uninstall.ts`、`test/compat/lifecycle-protection.linux.test.ts`、`doc/dev-log/dev-{YYYYMMDD}.md`。
- **验收**：任务／审批有序结算，切换后 exe／Schema／基线匹配且线程可恢复，候选失败、备份失败或未排空会阻断；仅在旧 Codex 确能读取原生状态时自动回退，否则冻结并保全证据；卸载仅移除登记的平台程序／服务，workspace、官方认证／Thread、主人原有 Codex 和全局 Node/npm 完整保留，不原地覆盖运行中二进制。

## 总回归、持续观测与交付（R48～R50）

### R48｜验收 17.1～17.4 与持续观测启动

- **前置**：R10、R23、R30、R31～R47 全部相关依赖已过；有两个真实 Linux UID、两个不同 ChatGPT 测试登录身份及 R29 留痕的桌面／手机性能预算；复用逐轮积累的测试脚本。
- **本轮工作**：对最终安装包运行主规范 17.1～17.4 自动化总回归，核对身份／认证、会话／队列／审批／双回显、文件／全部预览及强隔离双模式；在短测留基准后启动至少 24 小时多用户多会话持续观测并记录起始时间。
- **交付物**：建议 `test/acceptance/run-core-acceptance.ts`、`test/performance/soak-runner.ts`、`doc/dev-log/dev-{YYYYMMDD}.md`（按本轮小节追加验收与专项报告） 及矩阵证据链接。
- **验收**：两个身份／实例、完整会话生命周期、审批 CAS／默认拒绝、无重复原生正文与独立 log.md、全部格式及路径攻击均有实际结果；安全编辑禁直接／解释执行，受控执行可编译且跨界拒绝；缺真实身份、跳过脚本或安全失败不算整组通过；长测有版本／数据／负载／心跳和开始时间，本轮仅裁定已启动，不能把 24 小时算进 90 分钟。

### R49｜满 24 小时分析、故障回归与手册

- **前置**：R22、R29、R46、R47、R48；持续观测实际连续运行至少 24 小时且指标完整。期间可仅依据冻结实现先写手册，不改应用／策略／数据或重启观测环境；故障注入须观测结束后执行。
- **本轮工作**：分析 17.5 的并发、背压、内存／资源、历史规模与故障隔离，运行此前已实现的磁盘满／DB／进程掉线／审批超时／软删除恢复脚本，汇总成员手册和管理员安装／认证／诊断／备份／升级手册。
- **交付物**：建议 `test/performance/analyze-soak.ts`、`doc/dev-log/dev-{YYYYMMDD}.md`（按本轮小节追加验收与专项报告）、`docs/user-guide.md`、`docs/operations/runbook.md`；若 90 分钟内不能全部完成，记录 PARTIAL 并在剩余总预算内明确取舍和阻塞。
- **验收**：真实起止与连续心跳证明至少 24 小时，零跨用户／会话消息、日志、文件或审批串号；性能与稳定窗口内存符合 R29 依据总计划预先冻结的预算，多日事件回放注明模拟范围而不冒充真实经过时间；故障无重复启动／批准或错误清理原生／workspace，其他 UID 可用；缺时长、缺指标、途中改版及超预算均不通过，不倒改阈值，手册步骤与冻结版本一致。

### R50｜零破坏验收与全矩阵发布裁定 G4

- **前置**：R10、R30、R44～R49，所有任务状态、基线／包版本与全部 42 项 AC 覆盖矩阵已对账；复用既有完整性、升级、故障及卸载脚本，不在本轮从零补齐整套验收。
- **本轮工作**：核对主规范 17.6 的官方组件零破坏与候选升级／失败阻断／兼容回滚证据，逐项裁定 17.1～17.6 和 42 项 AC，冻结自研版本、依赖锁、Codex／Schema／策略指纹及安装包摘要，形成可审阅交付。
- **交付物**：建议 `test/acceptance/run-integrity-acceptance.ts`、`doc/dev-log/dev-{YYYYMMDD}.md`（按本轮小节追加验收与专项报告）、`docs/releases/v1.0.0.md`、`dist/release-manifest.json`，同步最终需求覆盖矩阵。
- **验收**：主人原有 Codex／全局 Node/npm 完整，官方二进制未被平台改写，原生状态变化能溯源官方流程，Token 不进入 DB／日志／样本；危险 RPC／未知审批拒绝、私有技能不串会话，候选失败阻断且回滚先判数据兼容；每项硬要求须有对应版本的真实 PASS，任何 FAIL／NOT_RUN／BLOCKED_TECH 不得汇总为已完成，预算结束如实列未完成项；交付不自动生产部署。


