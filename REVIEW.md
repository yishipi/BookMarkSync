# 1.1.0 审查与修复记录

日期：2026-12-09。本轮面向 **1.1.0**（多 Profile 统一总目录多工作区、克隆 Profile 冲突自愈、独立发布副本与离线端归档、因果上下文 HAMT 编码及增量回放日志）执行了多轮全量 Open Code Review 委托审查与复核。历史版本审查记录可在 Git 历史中查看。

## 已修复

| 级别 | 问题 | 修复后的行为 |
| --- | --- | --- |
| High | HAMT 因果上下文叶子节点读取与判等未用 `Object.hasOwn`，外部原型属性名 ID 可能干扰因果视图 | `seenSequence()`、`equalNodes()` 以及 `model.js` / `bookmarks.js` / `capture.js` 关键记录查找全面使用 `Object.hasOwn` 防护 |
| High | `forkActor()` 下调旧 `actor` 向量序号时未同步重映射非 `oldActor` 寄存器与 `pendingApply.records` 中的 `seen` | 统一遍历 `state.records`、`state.pendingApply.records` 与 `state.conflicts` 重映射所有超出已发布边界的因果视图 |
| High | 损坏前驱文件与已归档后继并存时，先删后继再删损坏前驱且中断可能导致后续同步因跳过已覆盖归档而永久报错 | 先移除全部损坏前驱且确认无遗留后再清理已归档后继；读盘遇到未解析损坏发布文件时按需回查已校验的覆盖归档 |
| Medium | 空目录并发新建 Hub 工作区时可能读到另一端刚创建的 0 字节 `BookMarkSync.hub.json` | 新增 `readHubForCreation()` 瞬态空文件短轮询等待，区分并发写入与文件损坏 |
| Medium | `apply()` 完成后若二次 `validateDocument()` 抛错，未先清空 `state.pendingApply` | 在 `captureLocal(state, after)` 完成后立即清空 `pendingApply` 并标记清理增量回放日志 |
| Medium | 单目录并发初始化复检未计入 `archivedDocuments` | 改为检查 `readWorkspace().merged.length`，避免绕过跨工作区切换预览确认 |
| Medium | `activeReplicas()` 未防 `replaces` 替代环路，且残留前驱存在时归档后不清理旧副本 | `activeReplicas()` 引入拓扑排序环路检测并拒绝循环替代；归档及同步清理按前驱到后继顺序移除已替代副本 |
| Medium | 取消跨工作区切换确认弹窗时，设置页「本端名称」输入框已被提前改写 | 仅在 `confirmConnection()` 确认切换成功后才更新名称输入框 |
| Medium | `archivedDocuments()` 吞掉权限撤销错误，且读取循环对 `directory-timeout` 不立即中止导致多次超时叠加 | 抽离 `isDirectoryPermissionError()` / `isDirectoryInterruption()`，在全部目录遍历与读取路径遇到权限或超时中断时立即向上抛出 |

## 文件覆盖与复核

使用 Open Code Review 委托流程（`ocr delegate`）：OCR 负责待审文件筛选与规则解析，由当前模型完成逐文件覆盖审查，没有调用第三方模型端点。

终审覆盖全部 19 个工作区变更文件：OCR 可审查的 15 个文件（`100%` 覆盖），以及工具默认排除、另行通读核对的 2 份 Markdown 文档与 2 个测试文件：

| 文件 | 状态 | 复核 |
| --- | --- | --- |
| `extension/background.js` | modified | reviewed |
| `extension/lib/bookmarks.js` | modified | reviewed |
| `extension/lib/capture.js` | modified | reviewed |
| `extension/lib/causal-codec.js` | added | reviewed |
| `extension/lib/causal-context.js` | added | reviewed |
| `extension/lib/engine.js` | modified | reviewed |
| `extension/lib/model.js` | modified | reviewed |
| `extension/lib/storage.js` | modified | reviewed |
| `extension/manifest.json` | modified | reviewed |
| `extension/options.css` | modified | reviewed |
| `extension/options.html` | modified | reviewed |
| `extension/options.js` | modified | reviewed |
| `package.json` | modified | reviewed |
| `scripts/full-browser-test.js` | modified | reviewed |
| `tests/helpers.js` | modified | reviewed |
| `README.md`、`README.en.md` | modified，OCR 默认排除 | 人工 reviewed |
| `tests/reliability.test.js`、`tests/multi-profile.test.js` | modified / added，OCR 默认排除 | 人工 reviewed |

终审 `total_files` 为 15，`reviewed_files` 为 15，`skipped_files` 为 0，`coverage_rate` 为 `100%`，未发现剩余 Critical、High 或 Medium 级别问题。

129 项单元测试、静态检查及真实 Chrome / Edge 的四组浏览器验证全部通过，详情见 [验证记录](VALIDATION.md)。本地临时浏览器验证目录不会提交或打包。
