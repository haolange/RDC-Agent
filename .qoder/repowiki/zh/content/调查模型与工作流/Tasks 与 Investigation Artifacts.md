# 任务与调查工件

<cite>
**本文引用的文件**   
- [src/main/investigation/InvestigationArtifactService.ts](file://src/main/investigation/InvestigationArtifactService.ts)
- [src/main/investigation/challengeEligibility.ts](file://src/main/investigation/challengeEligibility.ts)
- [src/main/investigation/reviewEvidenceClosure.ts](file://src/main/investigation/reviewEvidenceClosure.ts)
- [src/main/investigation/debuggerCompletion.ts](file://src/main/investigation/debuggerCompletion.ts)
- [src/main/investigation/missionBudgetPause.ts](file://src/main/investigation/missionBudgetPause.ts)
- [src/main/investigation/missionCompletionContract.ts](file://src/main/investigation/missionCompletionContract.ts)
- [src/main/investigation/investigationRecordKeys.ts](file://src/main/investigation/investigationRecordKeys.ts)
- [src/main/investigation/investigationHash.ts](file://src/main/investigation/investigationHash.ts)
</cite>

## 目录
1. [引言](#引言)
2. [系统边界与职责](#系统边界与职责)
3. [核心组件关系图](#核心组件关系图)
4. [任务驱动工件模型](#任务驱动工件模型)
5. [读写隔离、分页、哈希稳定性与事务一致性](#读写隔离分页哈希稳定性与事务一致性)
6. [关键接口：输入、返回、错误与不变式](#关键接口输入返回错误与不变式)
7. [证据、声明、实验、挑战、检查点与世界状态变更语义](#证据声明实验挑战检查点与世界状态变更语义)
8. [执行证据校验与挑战资格、证据闭包、调试完成](#执行证据校验与挑战资格证据闭包调试完成)
9. [典型路径：假设、验证、执行证据与结论](#典型路径假设验证执行证据与结论)
10. [渲染器面板注意事项](#渲染器面板注意事项)
11. [常见问题排查指南](#常见问题排查指南)
12. [结论](#结论)

## 引言
本文聚焦 RDC Agent 中“调查工件”与“任务”协作的权威数据与服务实现。重点说明 `InvestigationArtifactService` 如何统一管理 Artifact 的创建、读取、追加 evidence、状态收敛，以及事务包装下的持久化；解释 `Evidence`、`Claim`、`Experiment`、`Challenge`、`Checkpoint` 与 `WorldState` 等记录如何在任务调用服务时变更；并给出预算暂停、报告完成契约、证据挑战与审查闭包的约束。

该服务不是 UI 的状态仓库；Renderer 右侧 “Artifacts / Capture / Context” 只是投影视图，真正权威是主进程通过 Session Artifact Resolver 管理的工作区中的 index、manifest、content 记录与事务残留。

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:1-50](file://src/main/investigation/InvestigationArtifactService.ts#L1-L50)

## 系统边界与职责
`InvestigationArtifactService` 承担以下职责：
- 统一写入口：`writeRecord` 接收任意 Investigation Record，将其包装为 artifact manifest 并写入 index 与内容。
- 受锁读：`readRecord`、`list`、`readGraphRecords`、`createLookup` 等操作都进入会话级锁，避免并发交错。
- 完整性校验：解析 schema、三元内容哈希校验、就绪条件断言、record key 唯一性、world state 引用、experiment 执行证据链。
- 事务持久化：将 manifest、content、index 等 mutation 放入同一事务写入。
- 外部能力：RDC 执行回执查找、Session Artifact Resolver 解引用、审计修复、索引缓存。

```mermaid
graph TB
    Client["上层任务或调用方"] --> Service["InvestigationArtifactService"]
    Service --> Mutations["investigationArtifactMutations<br/>合并、替代、失效传播"]
    Service --> Txn["investigationTxn<br/>加锁、写入、恢复"]
    Service --> Resolver["SessionArtifactResolver"]
    Service --> Receipts["RdcExecutionReceipts"]
    Service --> Checks["InvestigationRecordChecks"]
    Service --> Repair["InvestigationReadRepair"]
    Client --> Renderer["Renderer 投影视图<br/>非权威状态"]
```

**图表来源**
- [src/main/investigation/InvestigationArtifactService.ts:1-50](file://src/main/investigation/InvestigationArtifactService.ts#L1-L50)
- [src/main/investigation/InvestigationArtifactService.ts:582-752](file://src/main/investigation/InvestigationArtifactService.ts#L582-L752)

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:1-120](file://src/main/investigation/InvestigationArtifactService.ts#L1-L120)
- [src/main/investigation/InvestigationArtifactService.ts:582-752](file://src/main/investigation/InvestigationArtifactService.ts#L582-L752)

## 核心组件关系图
`InvestigationArtifactService` 在写入流程中与多个领域组件耦合，形成清晰层次。

```mermaid
classDiagram
    class InvestigationArtifactService {
        +writeRecord(sessionId, input)
        +readRecord(sessionId, artifactId, expectedHash)
        +list(sessionId, filter)
        +assertExecutionEvidence(sessionId, experiment)
        +currentRecordVersion(sessionId, kind, recordKey)
    }
    class InvestigationRecordChecks
    class InvestigationReadRepair
    class InvestigationMutationReader
    class InvestigationTxnIo
    class RdcExecutionReceipts
    class SessionArtifactResolver
    class ChallengeEligibility {
        <<function openReportChallenges>>
    }
    class EvidenceClosure {
        <<function reviewEvidenceClosure>>
    }
    class DebuggerCompletion {
        <<function debuggerCompletionGap>>
    }
    class MissionCompletion {
        <<function enforceMissionTurnCompletion>>
    }

    InvestigationArtifactService --> InvestigationRecordChecks : "记录不变式"
    InvestigationArtifactService --> InvestigationReadRepair : "读取修复"
    InvestigationArtifactService --> SessionArtifactResolver : "index/manifest/content 路径"
    InvestigationArtifactService --> RdcExecutionReceipts : "签名执行证据"
    InvestigationArtifactService --> InvestigationMutationReader : "读取记录体"
    InvestigationArtifactService --> InvestigationTxnIo : "事务写入"
    MissionCompletion --> InvestigationArtifactService : "查询 checkpoint/report"
    DebuggerCompletion --> InvestigationArtifactService : "当前版本、执行证据匹配"
    EvidenceClosure --> InvestigationArtifactService : "遍历已激活记录"
    ChallengeEligibility --> InvestigationArtifactService : "列出 challenge 与种子依赖"
```

**图表来源**
- [src/main/investigation/InvestigationArtifactService.ts:1-120](file://src/main/investigation/InvestigationArtifactService.ts#L1-L120)
- [src/main/investigation/InvestigationArtifactService.ts:500-752](file://src/main/investigation/InvestigationArtifactService.ts#L500-L752)
- [src/main/investigation/challengeEligibility.ts:1-138](file://src/main/investigation/challengeEligibility.ts#L1-L138)
- [src/main/investigation/reviewEvidenceClosure.ts:1-155](file://src/main/investigation/reviewEvidenceClosure.ts#L1-L155)
- [src/main/investigation/debuggerCompletion.ts:1-70](file://src/main/investigation/debuggerCompletion.ts#L1-L70)
- [src/main/investigation/missionCompletionContract.ts:1-80](file://src/main/investigation/missionCompletionContract.ts#L1-L80)

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:1-120](file://src/main/investigation/InvestigationArtifactService.ts#L1-L120)
- [src/main/investigation/challengeEligibility.ts:1-138](file://src/main/investigation/challengeEligibility.ts#L1-L138)
- [src/main/investigation/reviewEvidenceClosure.ts:1-155](file://src/main/investigation/reviewEvidenceClosure.ts#L1-L155)
- [src/main/investigation/debuggerCompletion.ts:1-70](file://src/main/investigation/debuggerCompletion.ts#L1-L70)
- [src/main/investigation/missionCompletionContract.ts:1-80](file://src/main/investigation/missionCompletionContract.ts#L1-L80)

## 任务驱动工件模型
Tasks 不应直接改写业务结果，而应调用 `investigationArtifactService.writeRecord`，传入：
- `kind`：由 Kind Registry 解析的记录类型。
- `artifactId`：可选，未提供则自动生成。
- `mission`：按 kind 要求的 canonical mission，通常来自任务上下文。
- `record`：经过 schema 解析后仍保持业务字段的记录体。
- `status`：draft 或 ready。
- `sourceRefs`：ready report 必须包含至少一个 source ref。
- `supersedes`：可选替代 ID，用于替换旧版本。
- `title`、`summary`、`createdAt`、`worldStateId` 等元信息。

返回值是稳定摘要，而不是业务记录的简单副本：
- `manifest`：ManifestSchema 校验后的 Manifest。
- `contentUri`：内容 URI。
- `contentHash`：标准化 content hash。
- `record`：解析后的业务记录。
- `supersededArtifactId`：本次替代掉的前任 artifactId。

### 事务内生成副作用
一次 write 会累积下列 mutation：
1. 必要时标记相关 eivdence 失效并传播。
2. 若存在 supersedes，回收前代 record keys 并收集替代链。
3. experiment 写入时生成 closure mutations。
4. 写内容、写 manifest、更新 index entry、重写 index。
5. 通过 `commitInvestigationTxn` 原子写入。

```mermaid
flowchart TD
    Start["调用 writeRecord"] --> Lock["会话锁"]
    Lock --> Parse["解析 Schema<br/>构建 lookup"]
    Parse --> Invariants["记录不变式与隔离"]
    Invariants --> Hash["序列化 + sha256 前缀"]
    Hash --> ReadyCheck{"是否 ready？"}
    ReadyCheck -->|是| AssertReady["assertReady 三重检查"]
    ReadyCheck -->|否| Draft["保留 draft"]
    AssertReady --> Mutation["收集变更集"]
    Draft --> Mutation
    Mutation --> TxnWrite["事务提交"]
    TxnWrite --> Return["返回 Manifest、URI、Hash、Record"]
```

**图表来源**
- [src/main/investigation/InvestigationArtifactService.ts:90-280](file://src/main/investigation/InvestigationArtifactService.ts#L90-L280)

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:90-280](file://src/main/investigation/InvestigationArtifactService.ts#L90-L280)
- [src/main/investigation/InvestigationArtifactService.ts:500-752](file://src/main/investigation/InvestigationArtifactService.ts#L500-L752)

## 读写隔离、分页、哈希稳定性与事务一致性
### 读写隔离
所有公开读写方法均以 `withSessionLock` 包裹。会话被锁定期间：
- 内部用 `verifiedIndexes` 缓存已验证 index。
- 每次 commit 后清除缓存，使下一轮读取重新校验。
- 解锁后清理 session 集合，允许并发恢复和下一次锁竞争。
- `listForProjection` 捕获 store degraded 异常并返回空投影，而不让异常冒泡到 UI 订阅。

```mermaid
sequenceDiagram
    participant Caller as "调用者"
    participant Service as "InvestigationArtifactService"
    participant Lock as "会话锁"
    participant Cache as "已验证索引"
    participant IO as "事务 IO"
    Caller->>Service: read/write/list
    Service->>Lock: withSessionLock()
    Lock->>Cache: 获取或构造已验证索引
    Service-->>Caller: 返回结果
    Lock->>IO: 必要时提交事务
    Lock->>Cache: 清除验证缓存
```

**图表来源**
- [src/main/investigation/InvestigationArtifactService.ts:640-752](file://src/main/investigation/InvestigationArtifactService.ts#L640-L752)

### 分页与投影
- `list` 返回过滤后的 `InvestigationIndexEntry[]`，支持按 kind 与 status 过滤。
- `listForProjection` 返回 `{ artifacts, storeDegraded }`，供渲染层快速展示，退化时为 `[ ]`。
- `listManifests` 列出全部 manifest，失败项映射为 null。
- `readGraphRecords` 在当前锁下逐条 reconciled 读取。

需要注意：`list` 并非按页游标的分页 API，而是内存中的索引条目列表；大规模归档应由上层限制可见条目数量。

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:280-380](file://src/main/investigation/InvestigationArtifactService.ts#L280-L380)

### 哈希稳定性
服务保证三层一致：
1. index 的 `contentHash`。
2. manifest 的 `contentHash`。
3. 实际 content bytes 计算出的 hash。

读路径会对 expectedHash 做规范化去除 sha256 前缀后再比较，并通过 `assertTripleContentHash` 再次校验三元一致性。内容截断会被识别为 hash 不匹配。

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:230-312](file://src/main/investigation/InvestigationArtifactService.ts#L230-L312)
- [src/main/investigation/investigationHash.ts:1-100](file://src/main/investigation/investigationHash.ts#L1-L100)

### 事务一致性
- 写入使用 `commitInvestigationTxn` 聚合 content、manifest、index 等 mutation。
- index 缺失时优先判断是否存在同级 investigation 文件或事务残留，分别抛 `INVESTIGATION_INDEX_MISSING` 或 `INVESTIGATION_DEGRADED`。
- `recoverStore` 调用 `recoverInvestigationTxn` 尝试恢复未完成的事务。
- `txnIo` 只暴露 resolve 与 write，屏蔽具体存储细节。

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:572-752](file://src/main/investigation/InvestigationArtifactService.ts#L572-L752)

## 关键接口：输入、返回、错误与不变式
### 创建工件
- 接口：`writeRecord(sessionId, input)`
- 输入参数：
  - `kind`：来自 Kind Registry 的合法 investigation kind。
  - `artifactId`：可空，最终需满足全局唯一。
  - `mission`：canonical mission，report 必须匹配其 record 的 mission 约定。
  - `record`：解析后记录体，不得重复出现相同 record key token。
  - `status`：draft 或 ready。
  - `sourceRefs`：ready report 要求长度大于等于 1。
  - `supersedes`：可选目标 artifactId，必须已存在。
  - `createdAt`、`title`、`summary`、`worldStateId`。
- 返回：`{ manifest, contentUri, contentHash, record, supersededArtifactId }`。
- 主要不变式：
  - recordType 与 kind registry 匹配。
  - ready report 必须有 report contract。
  - experiment 必须通过执行证据校验。
  - worldStateId 必须存在并可绑定。
  - 新记录不得与已有 live 记录键冲突（可通过 supersedes 替代）。
  - contentHash 必须匹配序列化文本。

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:90-280](file://src/main/investigation/InvestigationArtifactService.ts#L90-L280)
- [src/main/investigation/InvestigationArtifactService.ts:610-698](file://src/main/investigation/InvestigationArtifactService.ts#L610-L698)

### 追加证据
追加证据通常体现为新的 Evidence/EvidencePack 或 ClaimSet 写入：
- 使用同一 `writeRecord`，kind 设为 evidence 或 claim_set。
- Evidence 通过 `claimIds`、`worldStateId`、`artifactRefs` 表明对 claim 和世界状态的支撑。
- EvidencePack 批量携带多个 evidence item，便于聚合。
- 若证据关联 experiment rollback verify evidence ids，需在后续 experiment 生命周期中闭合。

返回仍是 artifact 级摘要，而非修改既有 eivdence 字段；证据追加本质上是“追加新的证据版本”。

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:90-280](file://src/main/investigation/InvestigationArtifactService.ts#L90-L280)
- [src/main/investigation/reviewEvidenceClosure.ts:10-60](file://src/main/investigation/reviewEvidenceClosure.ts#L10-L60)

### 验证挑战资格
挑战资格检查区分两类查询：
- 针对 report 的真实 claims、source claims、evidence、experiment 开放挑战。
- 针对 task 调用的引用记录（以 content uri 引用）所落地的证据、实验、声明展开挑战域。

只有处于 open 状态且目标属于依赖种子才视为“相关开放挑战”。

**Section sources**
- [src/main/investigation/challengeEligibility.ts:1-138](file://src/main/investigation/challengeEligibility.ts#L1-L138)

### 关闭受审证据
`reviewEvidenceClosure` 根据已授权 refs 沿依赖树扩展，最多新增 64 个引用，超出部分标记为 limit；不在父授权范围内的标记为 outside-parent-grant。依赖包括：
- claim 到支持的 evidence 和实验。
- evidence 到 worldState 和 artifactRefs。
- experiment 到 hypothesis claim、baseline/variant/restored world state、execution evidence、rollback verify evidence。
- challenge 和 report 到目标。

**Section sources**
- [src/main/investigation/reviewEvidenceClosure.ts:1-155](file://src/main/investigation/reviewEvidenceClosure.ts#L1-L155)

### 完成调试任务
`debuggerCompletionGap` 要求因果或反事实结论：
- report 至少有一个因果/反事实 claim。
- claim 的 verification 必须是 replay_counterfactual。
- 结论所属 experiment 必须是 debugger mission。
- experiment 必须包含 execution evidence。
- 必须有当前可用的因果源 claim。
- 独立审阅必须覆盖：当前 result 的 current experiment、源 claim，及其 baseline 与 variant measurement 或图像。

若不满足则返回字符串诊断消息。

**Section sources**
- [src/main/investigation/debuggerCompletion.ts:1-70](file://src/main/investigation/debuggerCompletion.ts#L1-L70)

### 检查预算暂停与完成契约
预算暂停：
- budgetEvidence 必须是 provider-turns 或 tool-calls。
- provider-turns：剩余次数必须有限、正数、不超过上限。
- tool-calls：已消耗量必须达到上限。
- disposition 必须为 budget_paused。
- 必须引用与 checkpoint contentUri/contentHash 完全匹配的证据。

完成契约：
- 需要 sessionId。
- 需要 MissionCheckpoint。
- 需要 ready 或指定场景下的 draft report。
- final answer 不能为空。
- report 必须具备报告契约章节。
- report.status 必须允许完成状态。
- debugger 需通过 completion gap。
- optimizer 需要 A-B-A 可证伪实验并关闭。
- report 不得有相关 open challenge。

**Section sources**
- [src/main/investigation/missionBudgetPause.ts:1-30](file://src/main/investigation/missionBudgetPause.ts#L1-L30)
- [src/main/investigation/missionCompletionContract.ts:1-385](file://src/main/investigation/missionCompletionContract.ts#L1-L385)

## 证据、声明、实验、挑战、检查点与世界状态变更语义
| 类型 | 写入时机 | 可追加字段 | 收敛规则 | 关键不变式 |
|---|---|---|---|---|
| Evidence | 收集执行或观察结果 | artifactRefs、claimIds、worldStateId | 通过 Evidence/EvidencePack 追加新版本 | 不能重复已有 record id，除非替代 |
| Claim | 得出结论 | experimentId、compactProvenance | ClaimSet 聚合 claim items；旧 claim 可用 supersedes 替代 | proof/evidence 必须引用存在的 record key 或 compact provenance |
| Experiment | 计划并执行观测 | executionEvidence、rollback.verifyEvidenceIds | rollback 必须闭环，optimizer 必须可证伪 | 必须通过 `assertExecutionEvidence` |
| Challenge | 质疑结论 | targetRef、requiredFollowUp | 开放挑战影响报告完成 | 只能挑战 report seeds 或对应引用的证据/实验 |
| Checkpoint | 检查任务阶段 | unresolvedFrontier、checkpointId | 最晚一个有效 checkpoint 被视为当前 | 必须由任务或 agent 周期保存 |
| World State | 描述工作区快照 | worldStateId、worldStatePath | 世界状态可能被替代，依赖它的内容可能变 stale | replace/world_state 语义需明确引用 |
| EvidencePack | 聚合多条证据 | items | 不改变单条 evidence 定义，仅聚合引用 | items 内每个 evidenceId 仍须唯一 |
| ClaimSet | 聚合多条 claim | items | 同 workspace 内不可重复 claimId | 新建 claim item 不能重复历史 claimId |
| Report | 总结调查 | claims、evidenceIds、experimentIds、reportContract | 必须通过 report contract 与 completion contract | ready 时必须具备 sourceRefs、正确 mission |

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:90-280](file://src/main/investigation/InvestigationArtifactService.ts#L90-L280)
- [src/main/investigation/missionCompletionContract.ts:80-385](file://src/main/investigation/missionCompletionContract.ts#L80-L385)
- [src/main/investigation/reviewEvidenceClosure.ts:10-155](file://src/main/investigation/reviewEvidenceClosure.ts#L10-L155)

## 执行证据校验与挑战资格、证据闭包、调试完成
### 执行证据校验
service 内部维护 `signedExperimentCalls`，按开始时间、结束时间排序返回签名回执。`assertExecutionEvidence` 对单个 experiment 的 execution evidence 进行完整性检查，确保实验引用真实、可追踪的执行证据。

### 挑战资格
`openReportChallenges` 基于 report 中的 claim、evidence、experiment 构建种子集，再遍历 session 中所有 challenge，筛选出目标落在种子集中的 open challenge。这意味着跨 report 的 challenge 不会随意阻止任意报告。

### 证据闭包
`reviewEvidenceClosure` 以 granted refs 为起点广度优先展开，构建可审计证据子图。这保证了审阅者看到的引用不仅包括表面引用，还包括世界状态、tool output、rollback verify evidence、experiment 依赖等必要材料。

### 调试完成
当 mission 是 debugger 时，完成契约还会调用 `debuggerCompletionGap`，验证结论是否真的被“独立审阅的当前 experiment 和因果源 claim”所覆盖，否则不允许完成。

```mermaid
sequenceDiagram
    participant Task as "任务调用方"
    participant Service as "InvestigationArtifactService"
    participant Receipts as "RdcExecutionReceipts"
    participant Review as "审查器或完成契约"

    Task->>Service: create/append Evidence or Experiment
    Task->>Service: assertExecutionEvidence(experiment)
    Service->>Receipts: listWithRefs(experimentIds)
    Receipts-->>Service: signed receipts
    Service-->>Task: 校验结果
    Review->>Service: openReportChallenges(report)
    Service-->>Review: 相关 open challenges
    Review->>Service: reviewEvidenceClosure(granted)
    Service-->>Review: 完整可审 refs
    Review->>Service: enforceMissionTurnCompletion(input)
    Service-->>Review: receipt 或拒绝原因
```

**图表来源**
- [src/main/investigation/InvestigationArtifactService.ts:390-500](file://src/main/investigation/InvestigationArtifactService.ts#L390-L500)
- [src/main/investigation/challengeEligibility.ts:1-138](file://src/main/investigation/challengeEligibility.ts#L1-L138)
- [src/main/investigation/reviewEvidenceClosure.ts:1-155](file://src/main/investigation/reviewEvidenceClosure.ts#L1-L155)
- [src/main/investigation/missionCompletionContract.ts:1-200](file://src/main/investigation/missionCompletionContract.ts#L1-L200)

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:390-500](file://src/main/investigation/InvestigationArtifactService.ts#L390-L500)
- [src/main/investigation/challengeEligibility.ts:1-138](file://src/main/investigation/challengeEligibility.ts#L1-L138)
- [src/main/investigation/reviewEvidenceClosure.ts:1-155](file://src/main/investigation/reviewEvidenceClosure.ts#L1-L155)

## 典型路径：假设、验证、执行证据与结论
以下是一个 Debug / Analyze / Optimize 的示例路径：

1. **添加假设**  
   - 操作：写入一条 Claim，表达初始假设，可能引用现有 evidence 或 compact provenance。  
   - 可追溯工件：Claim 作为 draft 或 ready（取决于策略）。  
   - UI 状态：临时 hypothesis 输入框不属于 artifact。

2. **计划实验**  
   - 操作：写入 Experiment，包含 hypothesisClaimId、baselineWorldStateId、variantWorldStateId、待验证证据结构。  
   - 可追溯工件：Experiment draft。  
   - 注意：此时尚不存在执行证据。

3. **执行并收集执行证据**  
   - 操作：运行 agent/tool，获得 RDC 执行回执；之后写入 Execution Evidence 或将 receipt 与 experiment 关联。  
   - 可追溯工件：Evidence/EvidencePack 或由 runtime 产生的执行证据记录。  
   - 服务端校验：`assertExecutionEvidence`、`hasSignedMeasurement`、`matchesMeasuredImage`。

4. **允许挑战**  
   - 操作：向用户提供挑战窗口；只有目标属于 report seeds 或任务引用记录的 open challenge 才会阻塞完成。  
   - 可追溯工件：Challenge draft/ready。  

5. **闭环证据**  
   - 操作：使用 `reviewEvidenceClosure` 确定审查者可访问的最小引用集；补充缺失的世界状态或工具产物。  
   - 可追溯工件：更多 Evidence 或 artifactRefs。

6. **形成结论**  
   - 操作：写入或升级 Claim，必要时以 claim_set 聚合结论项。  
   - 可追溯工件：Claim 或 ClaimSet。

7. **写出报告**  
   - 操作：写入 kind=report 的 draft 或 ready，声明 chapter、claims、evidenceIds、experimentIds 和 report.contract。  
   - 可追溯工件：Report draft → ready。

8. **完成或预算暂停**  
   - 操作：调用 `enforceMissionTurnCompletion`。  
     - 如果已完成：返回 checkpointId、report artifactId、reportUri、reportHash。  
     - 如果是预算暂停：必须命中 checkpoint 的 unresolvedFrontier 并引用 checkpoint contentUri/hash。  
     - 如果是 partial：必须存在可展示的 partial investigation results。

### 可追溯与瞬态状态对照表
| 步骤 | 可追溯 artifact | 通常是 transient UI 状态 |
|---|---|---|
| 输入假设 | Claim draft | 表单输入、草稿变量 |
| 计划实验 | Experiment draft | 编辑器面板 |
| 执行观测 | Evidence / Execution Evidence / Receipts | 控制台输出、可视化预览 |
| 挑战 | Challenge draft/ready | 挑战弹窗、待办清单 |
| 审查闭包 | 新 Granted refs、补充 evidence | 审查侧边栏 |
| 结论 | Claim / ClaimSet | 结论卡片 |
| 报告 | Report draft → ready | 报告编辑区域 |
| 完成 | Mission Completion Receipt | 任务完成按钮 |

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:90-280](file://src/main/investigation/InvestigationArtifactService.ts#L90-L280)
- [src/main/investigation/missionCompletionContract.ts:1-385](file://src/main/investigation/missionCompletionContract.ts#L1-L385)
- [src/main/investigation/reviewEvidenceClosure.ts:1-155](file://src/main/investigation/reviewEvidenceClosure.ts#L1-L155)

## 渲染器面板注意事项
Renderer 右侧 Artifacts/Capture/Context panel 只是 `listForProjection` 或类似投影数据源的视觉表现。它不能代替 main 进程中的会话工件存储。

重要区分：
- 权威状态：Session Artifact Resolver 管理的工作区 index、manifest、content、transactions。
- 项目状态：`listForProjection` 返回的 artifacts 列表，即使 store degraded 也为空数组，而不抛出异常给 UI。
- 读取语义：API 调用应使用 `readRecord` 或 `createLookup`，而不是从 UI 控件直接拼装 artifactId 去访问文件。
- 事件驱动：UI 应在主进程写入并发布会话变更事件后刷新投影，不能在用户点击时绕过 service 直接写本地 state。

```mermaid
flowchart TD
    UI["Renderer 面板"] --> Project["会话投影<br/>listForProjection"]
    Project --> Store["Main 进程工件存储<br/>index / manifest / content"]
    UI --> Call["直接调用 createList/readRecord"]
    Call --> Service["InvestigationArtifactService"]
    Service --> Store
```

**图表来源**
- [src/main/investigation/InvestigationArtifactService.ts:300-360](file://src/main/investigation/InvestigationArtifactService.ts#L300-L360)
- [src/main/investigation/InvestigationArtifactService.ts:700-752](file://src/main/investigation/InvestigationArtifactService.ts#L700-L752)

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:300-360](file://src/main/investigation/InvestigationArtifactService.ts#L300-L360)

## 常见问题排查指南
### 1. artifact hash 不一致
症状：读取时抛 hash 不匹配或内容截断。
排查顺序：
1. 检查 expectedHash 是否带 `sha256:` 前缀并与标准化值一致。
2. 确认 read 过程没有被中间层截断 content。
3. 验证 index.contentHash、manifest.contentHash 与实际 content hash 三元一致。
4. 查看是否因事务未提交造成读取到不稳定中间状态。

建议优先使用 `readRecord(sessionId, artifactId, expectedHash)`，不要自己拼接 URI 读取后再二次 hash。

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:230-312](file://src/main/investigation/InvestigationArtifactService.ts#L230-L312)

### 2. 证据未闭环
症状：报告完成失败、challenge 未解决、独立审阅无法访问依赖。
排查顺序：
1. 使用 `reviewEvidenceClosure` 检查 granted refs 是否覆盖了 worldState、artifactRefs、rollback verifyEvidenceIds。
2. 检查 experiment.executionEvidence 是否存在且签名回执可找到。
3. 检查 claim.experimentId 是否在 report.experimentIds 中。
4. 检查 challenge 是否针对 open 目标且目标在 report seeds 或 task 引用范围内。

**Section sources**
- [src/main/investigation/reviewEvidenceClosure.ts:1-155](file://src/main/investigation/reviewEvidenceClosure.ts#L1-L155)
- [src/main/investigation/challengeEligibility.ts:1-138](file://src/main/investigation/challengeEligibility.ts#L1-L138)
- [src/main/investigation/missionCompletionContract.ts:200-385](file://src/main/investigation/missionCompletionContract.ts#L200-L385)

### 3. challenge 无法加入
症状：新 challenge 未出现在报告相关的开放挑战列表中。
排查顺序：
1. 确认 challenge 目标 targetRef.type 和 targetRef.id 准确。
2. 确认目标 claim、evidence 或 experiment 确实属于 report seeds 或任务引用记录。
3. 确认 challenge status 是 open。
4. 确认没有其它 report 或任务把不同目标误判成相关。

**Section sources**
- [src/main/investigation/challengeEligibility.ts:1-138](file://src/main/investigation/challengeEligibility.ts#L1-L138)

### 4. evidence 越权附加
症状：审查闭包不包含某 artifact，或权限检查拒绝依赖。
排查顺序：
1. 检查父级 granted refs 是否包含该 artifact。
2. 检查闭包省略原因：limit 或 outside-parent-grant。
3. 确认不是把 renderer 显示的 captured artifact 直接当作已授权内容。
4. 确认该 artifact 引用确实是被某个证据、claim、experiment 或 report 实际依赖。

**Section sources**
- [src/main/investigation/reviewEvidenceClosure.ts:1-155](file://src/main/investigation/reviewEvidenceClosure.ts#L1-L155)

### 5. txn 部分写入
症状：index 缺失、store degraded 或读取到半透明状态。
排查顺序：
1. 检查是否先写了 content 但尚未更新 index。
2. 检查是否存在 transaction 残留文件。
3. 检查 `hasInvestigationTxnResidue` 与 `recoverInvestigationTxn` 是否能自动恢复。
4. 检查调用方是否把多个 `writeRecord` 拆成独立步骤而没有在同一逻辑单元内重试。

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:600-752](file://src/main/investigation/InvestigationArtifactService.ts#L600-L752)

### 6. partialInvestigationResults 显示异常
症状：partial 模式下仍报 missing_report，或部分报告没有被接受。
排查顺序：
1. 确认输入为 partial disposition。
2. 确认提供了 sessionId 和 investigationStartedAt，或有 evidenceRefs。
3. 确认 partial results 中存在可定位的 report draft。
4. 确认 evidenceRefs 引用了该 draft report 的确切 contentUri 和 contentHash。
5. 确认 partial 结果与当前 mission 一致。

**Section sources**
- [src/main/investigation/missionCompletionContract.ts:160-220](file://src/main/investigation/missionCompletionContract.ts#L160-L220)

### 7. record key 冲突或 ID 重复
症状：抛出 duplicate ID 或 record id 重复。
排查顺序：
1. 确认写入 record 中没有重复记录 key token。
2. 确认要更新的不是全新 claim 而是版本升级，应复用 claimId 并通过 supersedes 替代前代。
3. 确认 claim_set.items 没有在 previously written claims 上重复 claimId。
4. 检查 supersedes 指向的是有效的已写入 artifact。

**Section sources**
- [src/main/investigation/InvestigationArtifactService.ts:610-698](file://src/main/investigation/InvestigationArtifactService.ts#L610-L698)
- [src/main/investigation/investigationRecordKeys.ts:1-200](file://src/main/investigation/investigationRecordKeys.ts#L1-L200)

## 结论
调查工件系统的核心思想是：任务只负责发起正确的 data operation，而 `InvestigationArtifactService` 负责把业务意图转化为事务一致的 manifest/index/content 写入，并强制执行 schema、hash、world state、执行证据、report contract 与 mission completion 约束。

关键设计要点可以概括为：
- 任务驱动变更：业务逻辑应调用 service API，而不是绕过 service 直接写文件。
- 幂等可审计：artifactId、recordKey、contentHash、manifest、index 共同构成稳定溯源链。
- 可挑战结论：challenge 必须作用于报告实际依赖的目标。
- 可审查证据：reviewEvidenceClosure 暴露最小必需依赖集。
- 可验证执行：experiment 必须连接签名执行证据。
- 可完成任务：budget pause 与 completion contract 是任务完成的硬边界。
- UI 仅投影：renderer 面板不能替代 main 进程状态权威。