# Markdown-First 知识库

<cite>
**本文引用的文件列表**   
- [overview.md](file://docs/architecture/overview.md)
- [knowledgeLanes.ts](file://src/main/knowledge/knowledgeLanes.ts)
- [knowledgeIndexSchema.ts](file://src/main/knowledge/knowledgeIndexSchema.ts)
- [KnowledgeIndexService.ts](file://src/main/knowledge/KnowledgeIndexService.ts)
- [KnowledgeQueryService.ts](file://src/main/knowledge/KnowledgeQueryService.ts)
- [knowledgeVocabulary.ts](file://src/main/knowledge/knowledgeVocabulary.ts)
- [KnowledgeTopicStore.ts](file://src/main/knowledge/KnowledgeTopicStore.ts)
- [KnowledgeWriteService.ts](file://src/main/knowledge/KnowledgeWriteService.ts)
- [KnowledgeImportService.ts](file://src/main/knowledge/KnowledgeImportService.ts)
- [KnowledgeExportService.ts](file://src/main/knowledge/KnowledgeExportService.ts)
- [knowledgeCardSchema.ts](file://src/main/knowledge/knowledgeCardSchema.ts)
- [knowledgeSensitiveText.ts](file://src/main/knowledge/knowledgeSensitiveText.ts)
- [knowledgeZip.ts](file://src/main/knowledge/knowledgeZip.ts)
- [knowledgeImages.ts](file://src/main/knowledge/knowledgeImages.ts)
- [knowledgeImageStaging.ts](file://src/main/knowledge/knowledgeImageStaging.ts)
- [knowledgeOperations.ts](file://src/main/knowledge/knowledgeOperations.ts)
- [vertical-investigation-convergence.md](file://docs/workflows/vertical-investigation-convergence.md)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构与核心组件](#项目结构与核心组件)
3. [为什么采用 Markdown-First](#为什么采用-markdown-first)
4. [索引流程与六车道检索](#索引流程与六车道检索)
5. [存储结构、权限与治理](#存储结构权限与治理)
6. [详细组件分析](#详细组件分析)
7. [依赖关系分析](#依赖关系分析)
8. [性能与规模建议](#性能与规模建议)
9. [调试指南](#调试指南)
10. [结论](#结论)

## 简介
RDC-Agent 的 knowledge store 以 Markdown 文档为中心，让工程师能够记录团队经验、诊断历史和 rdc-tool 用法；同时为 Agent 提供可追溯、可过滤、可版本化的检索输入。

这个设计的目标不是让 embedding 分数自动决定结论，而是把“匹配到的依据”和“被确认真实的结论”分开：Agent 可以用知识做 planning 和 inspection，但最终结论必须经过当前 case 的证据验证。文档是证据载体，不是直接写入会话产物的操作结果。

从架构上看，main 进程承担 Electron shell、IPC、工作流编排、session 存储、trace 以及外部能力调用。knowledge 子系统属于 main 内部的领域服务层，供上层 agent runtime 使用。

**章节来源**
- [overview.md:1-39](file://docs/architecture/overview.md#L1-L39)

## 项目结构与核心组件
`src/main/knowledge` 目录按职责分层：
- 数据模式与约束：卡片 schema、scope、relation、preview、case 章节等
- 索引层：扫描 Markdown 空间、构建不可变快照、计算 corpus hash
- 查询层：六 lane 排序、分页、token 校验、topic 合并、文本归一化
- 写入层：草稿、候选、已验证等生命周期与图片暂存
- 导入导出：包格式、Markdown 只读导出、敏感内容与绝对路径检查
- 持久状态：会话内 candidate/review 写入与乐观锁
- 主题管理：同义词主题及其对 card 的分配
- 通用支撑：原子写、ZIP 预算、图片限制、进度节流、取消

```mermaid
graph TB
    subgraph "索引"
        IDX["KnowledgeIndexService<br/>扫描空间与 Markdown 文件"]
        LANE["knowledgeLanes<br/>六车道与索引条目"]
        SCHEMA["knowledgeIndexSchema<br/>索引快照校验"]
    end

    subgraph "查询"
        QRY["KnowledgeQueryService<br/>六车道检索"]
        VOC["knowledgeVocabulary<br/>术语归一与同义词"]
        TOP["KnowledgeTopicStore<br/>主题与分配"]
    end

    subgraph "写入"
        WR["KnowledgeWriteService<br/>生命周期与原子写"]
        IMP["KnowledgeImportService<br/>导入规划与回滚"]
        EXP["KnowledgeExportService<br/>安全导出"]
        DS["KnowledgeDurableStore<br/>会话候选与审核"]
    end

    subgraph "支撑"
        FS["knowledgeFs / Card Schema<br/>正文、预览、章节、图片"]
        IMG["knowledgeImages / ImageStaging<br/>图片大小与暂存"]
        ZIP["knowledgeZip<br/>ZIP 解压/打包预算"]
        SEN["knowledgeSensitiveText<br/>敏感内容检查"]
        OPS["knowledgeOperations<br/>进度与取消"]
    end

    IDX --> QRY
    QRY --> VOC
    QRY --> TOP
    WR --> IDX
    IMP --> WR
    EXP --> FEAT["前端选择并调用"]
    DS --> FEAT

    FS --> IDX
    FS --> QRY
    IMG --> WR
    ZIP --> EXP
    SEN --> EXP
    OPS --> WR
    OPS --> IDX
```

**图示来源**
- [KnowledgeIndexService.ts:1-171](file://src/main/knowledge/KnowledgeIndexService.ts#L1-L171)
- [KnowledgeQueryService.ts:1-200](file://src/main/knowledge/KnowledgeQueryService.ts#L1-L200)
- [knowledgeLanes.ts:1-53](file://src/main/knowledge/knowledgeLanes.ts#L1-L53)
- [KnowledgeWriteService.ts:1-186](file://src/main/knowledge/KnowledgeWriteService.ts#L1-L186)
- [KnowledgeImportService.ts:1-200](file://src/main/knowledge/KnowledgeImportService.ts#L1-L200)
- [KnowledgeExportService.ts:1-182](file://src/main/knowledge/KnowledgeExportService.ts#L1-L182)
- [KnowledgeDurableStore.ts:1-200](file://src/main/knowledge/KnowledgeDurableStore.ts#L1-L200)

**章节来源**
- [knowledgeLanes.ts:1-53](file://src/main/knowledge/knowledgeLanes.ts#L1-L53)
- [KnowledgeIndexService.ts:1-171](file://src/main/knowledge/KnowledgeIndexService.ts#L1-L171)
- [KnowledgeQueryService.ts:1-200](file://src/main/knowledge/KnowledgeQueryService.ts#L1-L200)
- [KnowledgeWriteService.ts:1-186](file://src/main/knowledge/KnowledgeWriteService.ts#L1-L186)
- [KnowledgeImportService.ts:1-200](file://src/main/knowledge/KnowledgeImportService.ts#L1-L200)
- [KnowledgeExportService.ts:1-182](file://src/main/knowledge/KnowledgeExportService.ts#L1-L182)
- [KnowledgeDurableStore.ts:1-200](file://src/main/knowledge/KnowledgeDurableStore.ts#L1-L200)

## 为什么采用 Markdown-First
### 1. 证据优先于相似度
embedding store 更适合语义近似搜索；但渲染与驱动调试问题往往需要精确坐标、时间戳、命令参数、平台版本、GPU vendor/arch 等结构化信息。Markdown frontmatter 能表达 `type`、`lifecycle`、`scope`、`relations`、`caseId`、`chapters`（如 symptoms/evidence/rootCause/experimentVerification/fix），使检索结果保留可审计依据。

索引中的 `contentHash`、`updatedAt` 和 corpus revision 用于判断索引是否过期；读取原始 Markdown 才是最终事实来源。因此，“找到相关文档”不等于“引用它的结论”。

### 2. 可人工审查与治理
Markdown 可以由开发者直接阅读、diff、review；它允许在文档中明确区分症状、证据、根因、实验、修复和开放问题。当 Agent 将某条历史 diagnosis 作为线索时，最终结论应来自当前 capture 上的 evidence；低置信度知识只能进入 reasoning，不能升级为 conclusion。

### 3. 可复用而非复制
package 格式支持再次 import；markdown 输出仅用于阅读和报告引用。导出时会检查敏感内容和本地绝对路径，避免把凭据或机器上下文泄露到知识库之外。

**章节来源**
- [knowledgeCardSchema.ts:1-200](file://src/main/knowledge/knowledgeCardSchema.ts#L1-L200)
- [KnowledgeIndexService.ts:57-133](file://src/main/knowledge/KnowledgeIndexService.ts#L57-L133)
- [KnowledgeExportService.ts:63-85](file://src/main/knowledge/KnowledgeExportService.ts#L63-L85)
- [knowledgeSensitiveText.ts:1-30](file://src/main/knowledge/knowledgeSensitiveText.ts#L1-L30)

## 索引流程与六车道检索
### 六车道定义
检索顺序由常量明确声明：Identity/Path → Scope/Metadata → Lexical → Structural → Relation/Graph → Temporal/Version。顺序本身就是一种治理契约：更精确的身份与作用域先于全文关键词，结构性片段再于模糊词汇，图关系补充关联，时间与版本控制冲突与演进。

六车道类型和相关请求/结果类型通过 shared 类型导出，并由 `knowledgeCorpusHash` 为整个语料生成稳定哈希。

### 索引重建步骤
1. 枚举 spaces：user space 加每个 project workspace 的 knowledge path。
2. 遍历每个 space 下的 Markdown 文件，跳过不可读项。
3. 解析 frontmatter：cardId、title、type、lifecycle、scope、relations、caseId、sourceStatus 等。
4. 提取 H1-H3 标题作为 structural headings。
5. 拼接 title/body/relativePath 的 lowercase 文本作为 lexical 字段。
6. 抽取 preview，默认取 body 前若干字符。
7. 计算 source content hash、mtime，并按 relativePath 排序。
8. 生成 snapshot，包含 revision、builtAt、cards 列表；原子替换快照文件。
9. 调用方使用 snapshot.revision 进行查询一致性保护。

```mermaid
flowchart TD
    Start(["开始重建索引"]) --> ListSpaces["枚举 user space 与 project spaces"]
    ListSpaces --> WalkFiles["遍历 Markdown 文件，最多走指定深度"]
    WalkFiles --> ParseFrontmatter["解析 frontmatter：<br/>身份、作用域、关系、章节"]
    ParseFrontmatter --> ExtractStructural["提取 1-3 级标题作为结构片段"]
    ExtractStructural --> BuildLexical["拼接标题、正文、路径构造关键词字段"]
    BuildLexical --> HashContent["计算正文哈希与更新时间"]
    HashContent --> CollectEntries["收集所有有效卡片并排序"]
    CollectEntries --> ComputeRevision["计算 corpus revision"]
    ComputeRevision --> WriteSnapshot["原子写入知识索引快照"]
    WriteSnapshot --> End(["完成"])
```

**图示来源**
- [KnowledgeIndexService.ts:61-171](file://src/main/knowledge/KnowledgeIndexService.ts#L61-L171)
- [knowledgeLanes.ts:16-53](file://src/main/knowledge/knowledgeLanes.ts#L16-L53)
- [knowledgeIndexSchema.ts:1-31](file://src/main/knowledge/knowledgeIndexSchema.ts#L1-L31)

### 六车道检索含义
| 车道 | 实际职责 | 典型场景 |
|---|---|---|
| Identity/Path | 通过 cardId、spaceId、relativePath、type、lifecycle 精确定位 | 引用已知诊断、锁定某个案例卡 |
| Scope/Metadata | 按 project/engine/platform/gpu/capture/pipelineStage 等作用域过滤 | 只在某项目或 Android 设备相关知识内检索 |
| Lexical | 基于 normalize + 同义词 + 分词的自然语言匹配 | 用户描述症状、工具名、英文中文混合关键词 |
| Structural | 利用标题层级、章节内容片段定位 | “请查看 evidence 章节”“定位某个 H2/H3” |
| Relation/Graph | 通过 relations 跳转上下游案例或配套说明 | A 问题导致 B 问题，B 有独立 root cause |
| Temporal/Version | 使用 updatedAt、revision、lifecycle、versioned scope | 最新实现、已废弃方案、按工程阶段比较 |

### Lexical 与主题增强
`knowledgeVocabulary` 使用 NFKC 标准化、小写化、按长度退火的正则替换，并把同义词组映射成内部占位符；查询侧按 `Intl.Segmenter` 切分词段后逐词查找。这使 “shader/着色器”“texture/纹理” 等术语在检索时等价，但不会改写任何知识本体。

KnowledgeTopicStore 则在 user space 下维护显式主题和分配关系；仅在 card 的 `contentHash` 未变化时才显示对应 topic，避免旧分配误导查询结果。

**章节来源**
- [knowledgeLanes.ts:5-26](file://src/main/knowledge/knowledgeLanes.ts#L5-L26)
- [KnowledgeIndexService.ts:61-133](file://src/main/knowledge/KnowledgeIndexService.ts#L61-L133)
- [KnowledgeQueryService.ts:1-120](file://src/main/knowledge/KnowledgeQueryService.ts#L1-L120)
- [knowledgeVocabulary.ts:1-66](file://src/main/knowledge/knowledgeVocabulary.ts#L1-L66)
- [KnowledgeTopicStore.ts:1-161](file://src/main/knowledge/KnowledgeTopicStore.ts#L1-L161)

## 存储结构、权限与治理
### 存储位置
- 用户 knowledge space：由 app path service 提供的用户 RDC knowledge 目录。
- 项目 knowledge space：每个 project workspace 的 knowledge path。
- 应用状态区：索引快照、导入暂存、图片 staging、zip/yaml 包等。
- 会话知识状态：每个 session 的 `knowledge-state.json`，保存 candidate 和 review。

### 文件与记录边界
- Markdown 卡片：frontmatter + body，必要时附带 images。
- `.topics.json`：user knowledge space 外的主题元数据，受 lock 保护。
- `knowledge-index.json`：原子写入的只读快照，reader 自行检测 stale。
- 会话 durable state：每 session 一份，带乐观 revision 与 contentHash。
- package 与 zip：export 目标由主进程对话框选择，renderer 不直接提供路径。

### 权限与人机确认
`KnowledgeWriteService` 要求写操作携带 `AgentPermissionMode` 与 `HumanConfirmation`。如果 `explicitHumanConfirmation !== true`，在非显式确认模式下会拒绝直接写知识。这意味着普通 diagnostic hint 不会变成 verified/promoted 文档。

写入还执行以下验证：
- draft 不能直接走 `promote`，必须先成为 candidate。
- sourceStatus=fixed 不能标记为 verified。
- verified/promoted 若有缺失资产会失败。
- verified 的 case 必须补全 required chapters。
- 有 image 引用时必须存在对应图片或 staged 图片。

### 安全与脱敏
导出服务会跳过包含 secret 值或本地绝对路径的卡，除非它们能在本地环境安全打开且图像完整。secret 检测涵盖常见 API key、GitHub token、AWS key、Slack token、JWT、bearer 与通用 `password=`/`client_secret=` 等形式；同时拒绝 Windows 盘符、UNC 与 POSIX 绝对路径。

import 同样使用相同 secret 检测，确保“禁止导出”的同样标准也阻止恶意或不合规内容进入库中。

```mermaid
flowchart TD
    Input["新增知识内容"] --> Mode{"是否为 Agent 自动写入？"}
    Mode -->|是| Confirm{"是否有显式人类确认？"}
    Confirm -->|否| Reject["拒绝写入"]
    Confirm -->|是| Validate["校验 lifecycle、章节、资产与路径"]
    Mode -->|否| Validate
    Validate --> Atomic["原子写入 Markdown/图片"]
    Atomic --> Rebuild["重建索引"]
    Rebuild --> Ready["可被检索，但仍需证据验证结论"]
```

**图示来源**
- [KnowledgeWriteService.ts:44-186](file://src/main/knowledge/KnowledgeWriteService.ts#L44-L186)
- [knowledgeSensitiveText.ts:1-30](file://src/main/knowledge/knowledgeSensitiveText.ts#L1-L30)

**章节来源**
- [KnowledgeWriteService.ts:1-186](file://src/main/knowledge/KnowledgeWriteService.ts#L1-L186)
- [KnowledgeDurableStore.ts:1-200](file://src/main/knowledge/KnowledgeDurableStore.ts#L1-L200)
- [KnowledgeTopicStore.ts:1-161](file://src/main/knowledge/KnowledgeTopicStore.ts#L1-L161)
- [knowledgeSensitiveText.ts:1-30](file://src/main/knowledge/knowledgeSensitiveText.ts#L1-L30)

## 详细组件分析
### KnowledgeIndexService：索引入口与快照
该服务负责列举 spaces、扫描 Markdown、解析 frontmatter、生成 index entry 并最终产出 `KnowledgeIndexSnapshot`。snapshot 只包含摘要，不直接持有 Markdown 全文；具体 card 内容仍通过 query 服务读取源文件。

重要点：
- `collectEntries` 每次扫描全部可读 cards，跳过异常文件但不中断。
- `getOrRebuild` 先读已存在的 snapshot，比较 `corpusHash`，只有过期才重建。
- `rebuild` 原子写入快照文件；中途抛错会保留旧快照。
- `now()` 依赖可注入，便于测试与可重现行为。

```mermaid
sequenceDiagram
    participant Admin as "管理员或系统任务"
    participant Service as "KnowledgeIndexService"
    participant Space as "spaces/Markdown files"
    participant FS as "文件系统"
    participant Store as "StorageIo"

    Admin->>Service: rebuild()
    Service->>Space: 枚举 spaces 与 root paths
    loop 每个 space
        Service->>FS: walkMarkdownFiles(root)
        Service->>FS: readFile(absolutePath)
        Service->>FS: statMtime(absolutePath)
        Service->>Service: 解析 frontmatter, 提取 heading, lexical, preview
    end
    Service->>Service: 排序并计算 contentHash/corpusHash
    Service->>Store: writeJsonAtomic(knowledge-index.json)
    Store-->>Service: 写入成功
    Service-->>Admin: 返回 snapshot
```

**图示来源**
- [KnowledgeIndexService.ts:24-171](file://src/main/knowledge/KnowledgeIndexService.ts#L24-L171)

**章节来源**
- [KnowledgeIndexService.ts:24-171](file://src/main/knowledge/KnowledgeIndexService.ts#L24-L171)
- [knowledgeLanes.ts:16-53](file://src/main/knowledge/knowledgeLanes.ts#L16-L53)

### KnowledgeQueryService：六车道检索、分页与话题合并
查询服务负责把 `limit`/`offset`/`expectedRevision`/`scope`/关键词转为有序的 hits。它：
- 通过 listSpaces 暴露 user/project knowledge 范围。
- 通过 listCards/getCard 列出或读取单张 card，并对相对路径执行 `resolveWithinRoot` 防止目录穿越。
- 支持 scoped 相等匹配与 exclusions。
- 在 user space 中合并 KnowledgeTopicStore 的主题，前提是 topic assignment 的 `contentHash` 与卡片一致。
- 对 keyword 使用 vocabulary 归一与同义词替换。
- 通过 `expectedRevision` 保证查询期间索引未变化；否则返回版本号冲突错误。

分页 limit 最大为 100；默认值、工具调用默认值等不同消费端可以设置不同上限。编译聚合产物时，默认限制通常为 12 条以避免提示过长。

```mermaid
flowchart TD
    Request["接收查询请求"] --> Validate["校验 offset/limit/expectedRevision/scope"]
    Validate --> FetchSnap["读取或重建索引快照"]
    FetchSnap --> FilterScope["按 scope 与 exclusions 过滤"]
    FilterScope --> SearchLexical["lexical 关键词匹配+同义词"]
    SearchLexical --> MatchStructural["structural headings/body"]
    MatchStructural --> MergeTopics["合并用户 topic 标签"]
    MergeTopics --> SortScores["按 lanes 与 score 排序"]
    SortScores --> Page["offset/limit 分页"]
    Page --> Return["返回 KnowledgeQueryResult"]
```

**图示来源**
- [KnowledgeQueryService.ts:1-120](file://src/main/knowledge/KnowledgeQueryService.ts#L1-L120)
- [knowledgeVocabulary.ts:17-66](file://src/main/knowledge/knowledgeVocabulary.ts#L17-L66)

**章节来源**
- [KnowledgeQueryService.ts:1-200](file://src/main/knowledge/KnowledgeQueryService.ts#L1-L200)
- [knowledgeVocabulary.ts:1-66](file://src/main/knowledge/knowledgeVocabulary.ts#L1-L66)

### KnowledgeWriteService：写入与生命周期管控
写入服务是唯一允许主动修改 Markdown 知识库的服务。它：
- 要求 `AgentPermissionMode` + `HumanConfirmation`。
- 阻止非法生命周期转换。
- 校验 missing chapters 与 missing assets。
- 原子写 markdown，并在覆盖模式下重写校验。
- 处理 staged images：先放回到卡对应临时目录，写入成功后迁移，再清理。
- 完成后触发索引重建。

它不会改变 tool set，也不会直接写入 session artifacts；输出只是 knowledge markdown 文件与必要的 images。

**章节来源**
- [KnowledgeWriteService.ts:1-186](file://src/main/knowledge/KnowledgeWriteService.ts#L1-L186)
- [knowledgeImageStaging.ts:1-53](file://src/main/knowledge/knowledgeImageStaging.ts#L1-L53)

### KnowledgeImportService：导入规划与回滚
导入不盲目写文件。它会先 ingested 输入源，再对比 space 中已有 occupant，产出 planned 结果。若同一 `cardId` 或同一 `caseId` 已存在，则可能标记为 already-present 或 conflict。

导入过程会捕获要覆盖的文件与图片，失败时可恢复原状。这对“新增一个诊断文档但遇到重复 caseId”的场景很关键。

**章节来源**
- [KnowledgeImportService.ts:1-200](file://src/main/knowledge/KnowledgeImportService.ts#L1-L200)

### KnowledgeExportService：安全导出
导出根据 request 支持 space 级导出或显式 cardRefs。每张卡会被检查：
- 缺失 asset 不允许导出。
- 包含 secret 值或本地绝对路径不允许导出。
- 图片相对路径合法且大小不超过限制。
- 所有 declared images 都存在才能保留图片；否则整卡被排除。

导出格式可以是 package（可再导入）或 markdown（仅供阅读）。

**章节来源**
- [KnowledgeExportService.ts:1-182](file://src/main/knowledge/KnowledgeExportService.ts#L1-L182)
- [knowledgePackage.ts:1-38](file://src/main/knowledge/knowledgePackage.ts#L1-L38)

### KnowledgeDurableStore：会话内候选与审核
durable store 不是 knowledge index，而是每个 session 的知识候选与审核态记录。它为 candidate/review 提供：
- 按 candidateId/reviewId 更新。
- optimistic concurrency control，含 expectedRevision 冲突。
- directory-level lock，避免跨进程并发损坏。
- 未知 session 返回空文档而不是报错。

这是 agent 在工作流中缓存“待评估知识”的地方，不是 public knowledge base。

**章节来源**
- [KnowledgeDurableStore.ts:1-200](file://src/main/knowledge/KnowledgeDurableStore.ts#L1-L200)

## 依赖关系分析
```mermaid
graph LR
    Shared["@shared/types/knowledge"] --> CardSchema["knowledgeCardSchema"]
    AppError["@shared/errors/appError"] --> Durable["KnowledgeDurableStore"]
    AppError --> Zip["knowledgeZip"]

    CardSchema --> Index["KnowledgeIndexService"]
    CardSchema --> Query["KnowledgeQueryService"]
    CardSchema --> Write["KnowledgeWriteService"]

    Vocabulary["knowledgeVocabulary"] --> Query
    TopicStore["KnowledgeTopicStore"] --> Query

    Index --> Query
    Write --> Index

    Export["KnowledgeExportService"] --> Sensitive["knowledgeSensitiveText"]
    Export --> Zip
    Import["KnowledgeImportService"] --> Write
```

**图示来源**
- [KnowledgeQueryService.ts:1-40](file://src/main/knowledge/KnowledgeQueryService.ts#L1-L40)
- [KnowledgeIndexService.ts:1-40](file://src/main/knowledge/KnowledgeIndexService.ts#L1-L40)
- [KnowledgeWriteService.ts:1-40](file://src/main/knowledge/KnowledgeWriteService.ts#L1-L40)
- [KnowledgeExportService.ts:1-30](file://src/main/knowledge/KnowledgeExportService.ts#L1-L30)
- [KnowledgeImportService.ts:1-40](file://src/main/knowledge/KnowledgeImportService.ts#L1-L40)

## 性能与规模建议
### 索引成本
索引过程遍历所有 known space 的所有 Markdown 文件。随着团队文档增长，`rebuild` 的成本会线性增加。建议：
- 不要对每次写都阻塞 UI，使用异步 rebuild 与 progress throttle。
- 对大 repo 引入增量或变更指纹策略；目前实现用 `updatedTime`/`contentHash` 配合 corpus revision 做整体失效。
- 限制 `MAX_WALK_DEPTH`，避免极深目录树拖慢扫描。
- 对 preview 文本截断到固定长度，避免不必要的大对象进入查询结果。

### 查询成本
keyword 匹配、scope 过滤、分页、topic 合并都在内存中对 snapshot 执行。应避免：
- 单次查询返回过多 hit；使用 `limit` 控制在 100 以内。
- 对每个 agent turn 重复扫描源码文件；尽量基于 index snapshot 做 first-pass，按需再读 detail。
- 过度细分 knowledge space；space 太多会放大枚举和路径校验开销。

### 导入与导出规模
- import 默认字节预算约为 2MB；package 解压预算约 32MB。
- 图片单个上限约为 2MB。
- ZIP 名称会拒绝 `\0`、`: `、包含 `..`、空段等危险命名，避免目录穿越。

### 治理建议
- 控制知识库规模：鼓励 reusable chapter，例如症状、evidence、root cause、experiment verification 等，避免复制大量日志。
- 避免重复片段：同一诊断只保留 canonical location，其他卡通过 relation 链接。
- 脱敏：不要在 markdown 中粘贴 bearer token、API key、SSH key、AWS key、JWT 或本机绝对路径。导出时这些内容会导致卡被排除。
- 评估证据等级：verified/promoted 表示更高可信，但仍不应绕过当前 case 的证据验证。

**章节来源**
- [KnowledgeQueryService.ts:250-340](file://src/main/knowledge/KnowledgeQueryService.ts#L250-L340)
- [knowledgeOperations.ts:1-108](file://src/main/knowledge/knowledgeOperations.ts#L1-L108)
- [knowledgeZip.ts:1-82](file://src/main/knowledge/knowledgeZip.ts#L1-L82)
- [knowledgeImages.ts:1-20](file://src/main/knowledge/knowledgeImages.ts#L1-L20)

## 调试指南
### 常见问题与排查思路

| 现象 | 首查层 | 可能原因 | 修复建议 |
|---|---|---|---|
| 文档已添加但未检索到 | Identity/Path → Scope/Metadata | 文件不在 user/project knowledge path；relativePath 不符合规则；scope 过窄；index 未重建 | 检查 space.rootPath、knowledge-index.json revision、card.scope、exclusions |
| 关键字搜不到 | Lexical | frontmatter 未被纳入 lexical；大小写或中英文差异；缺少 synonym | 核对 lexical 拼接方式、vocabulary 同义词、normalize 行为 |
| 结果过于碎片化 | Structural/Lexical | 文档没有清晰 H1/H2/H3，或每个段落太短 | 增加标题层级和可引用章节，减少重复正文 |
| 特定项目知识不可见 | Scope/Metadata | card.scope.project 或其他 axis 不一致 | 在 frontmatter 中添加正确 scope，或用 exclusions 排除噪声 |
| 图关系跳不到预期卡 | Relation/Graph | targetCardId 错误或未重建索引 | 修正 relations.targetCardId，并确保索引 snapshot 一致 |
| 时间/版本相关逻辑失效 | Temporal/Version | mtime 未更新、snapshot stale、lifecycle 不匹配 | 重新写卡、trigger rebuild、检查 revision |
| agent 检索结果不能直接作为结论 | Retrieval 语义 | retrieval 是 read-only input | 使用 retrieval 作依据，结合 current trace/evidence 形成结论 |

### 针对 agent 的设计要点
检索结果是 agent planning 与 inspection 的可检索输入，但不是 tool set，也不是 session artifact writer。若 agent 想“写入诊断”，应走：
1. 先作为 candidate 进入会话 durable store；
2. 经 human confirmation 与 evidence pipeline；
3. 通过 write/promote 进入 knowledge markdown；
4. 然后才可能被后续查询发现；
5. 最终结论仍需由当前 evidence 验证，不能只因 similarity score 高就升级。

### 示例：新增“Android capture 无法 replay”的诊断文档
假设你要新增一个 case，目标是让工程师在未来遇到类似 Android remote playback 问题时找到经验。

推荐做法：
- 放到对应 project knowledge path 或用户知识目录，具体取决于该问题是团队公共经验还是项目私有经验。
- type 设为 `case`，initial lifecycle 设为 `draft` 或 `candidate`。
- scope 中至少填写：
  - `capture: android`
  - `platform: android`
  - `engine: renderdoc`
  - 如果有设备型号，填写 `device` 和 `gpuVendor`/`gpuArch`
- chapters 中使用 structured sections：
  - claim：问题陈述
  - symptoms：Android 无法 replay 的症状
  - evidence：抓取的 capture、事件序列、renderdoc log
  - rootCause：确认的根因
  - experimentVerification：如何复现/恢复
  - fix：已验证修复
- relations：指向 rdc-tool 使用说明、驱动或 SDK 文档；如果另一个 bug 是诱因，建立 dependsOn/blockedBy 之类关系。
- images：只附最小必要截图/日志片段；不要把长串密钥和本地绝对路径放进正文。
- 不要一次性把完整 long log 塞入 markdown；用 excerpt + file ref + evidence 链接代替。

如果要由 system 辅助生成：
- 先用 import service plan：检测重复 caseId、冲突路径、缺失资产。
- 不直接 overwrite 已有 verified/promoted 内容。
- 写入时传入 agentPermissionMode 与 explicitHumanConfirmation。
- 成功后重建索引，等待 index change 后再依赖新文档进行检索。

### 在 debugging agent 提示中使用结构化片段
- 给出 cardId 或 stable relativePath，而不是只给一段模糊自然语言。
- 明确希望 agent 读哪个 section，例如“只参考 evidence 和 experimentVerification，不要把 draft hypothesis 当作结论”。
- 要求 agent 标注 confidence，并要求它与当前 trace 上读取到的 observation 交叉验证。
- 如果检索结果包含多个 low-confidence hits，把它们排为 alternative hypotheses，而不是直接选最高 score 那条。

### 导出报告时的引用规则
- 只引用经 evidence 验证的结论，并写明适用范围与未决条件。
- 引用片段而非完整日志：使用有限行摘要、前后文坐标或附件引用。
- 不包含 secret 或本机绝对路径；若必须记录日志，先脱敏。
- 如果是可协作交付，优先使用 package 格式以便对方 re-import；如果是内部汇报，markdown 格式可接受。

```mermaid
flowchart TD
    Plan["agent planning"] --> Retrieve["read-only knowledge retrieval"]
    Retrieve --> Inspect["结合 trace/evidence 检查"]
    Inspect --> Hypothesis{"是否需要新增知识？"}
    Hypothesis -->|否| Report["输出临时推理"]
    Hypothesis -->|是| Candidate["写入会话候选"]
    Candidate --> Evidence["补充证据与人类确认"]
    Evidence --> Author["撰写 markdown 卡片"]
    Author --> Promote["评审后提升生命周期"]
    Promote --> Conclusion["当前 case 结论仍可被 new evidence 推翻"]
```

**图示来源**
- [KnowledgeDurableStore.ts:60-180](file://src/main/knowledge/KnowledgeDurableStore.ts#L60-L180)
- [KnowledgeWriteService.ts:120-186](file://src/main/knowledge/KnowledgeWriteService.ts#L120-L186)
- [vertical-investigation-convergence.md:1-200](file://docs/workflows/vertical-investigation-convergence.md#L1-L200)

## 结论
Markdown-First knowledge store 的核心价值是把“经验证据”放在人可读、可审查、可溯源的文件中，同时为 Agent 提供结构化的检索通道。六车道检索顺序体现了治理意图：先身份与作用域，再关键词与章节结构，最后通过关系与时间维度扩展召回面。

对开发者和高级用户的实践建议可以总结为：
1. 把 Markdown 文档当作 evidence carrier，embedding 或 lexical score 都不是证据。
2. 把 scope、lifecycle、chapters、relations 当作契约，而不只是可选 metadata。
3. 检索是 agent planning 的只读输入，不改变工具集，也不直接产生 session artifacts。
4. 真正提升生命周期、进入持久 knowledge store 的内容必须经过证据和人审路径。
5. 控制知识库规模、避免日志复制、强制脱敏、估算索引与导入/导出成本。
6. 遇到问题时按 identity/scope → lexical/structural → graph/temporal 分层排查，而不要一开始就调大 search breadth。