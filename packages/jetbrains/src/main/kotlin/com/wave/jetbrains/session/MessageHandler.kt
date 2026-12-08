package com.wave.jetbrains.session

import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.fileChooser.FileChooser
import com.intellij.openapi.fileChooser.FileChooserDescriptorFactory
import com.intellij.openapi.project.Project
import com.wave.jetbrains.WaveBackendService
import com.wave.jetbrains.WavePanelHolder
import com.wave.jetbrains.bridge.PlanPreviewBuilder
import com.wave.jetbrains.ide.IdeContextReader
import com.wave.jetbrains.ide.IdeService
import com.wave.jetbrains.stdio.StdioAgent
import com.wave.jetbrains.stdio.StdioClient
import com.wave.jetbrains.stdio.StdioClientException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.util.Base64
import javax.swing.SwingUtilities

/**
 * 插件变更的就地重载（spec plugin「插件变更的就地重载」）：文案与 SDK 导出的
 * `PLUGIN_CHANGE_PENDING_MESSAGE` / `PLUGIN_RELOADED_MESSAGE` 逐字一致。
 */
private const val PLUGIN_CHANGE_PENDING_MESSAGE = "插件已变更。运行 /reload-plugins 使其生效。"
private const val PLUGIN_RELOADED_MESSAGE = "插件已重载。"

/**
 * Dispatches webview commands → stdio RPC / local actions.
 * Mirrors packages/vscode/src/session/messageHandler.ts.
 *
 * Field names, response command names and payload structures match the VSCE implementation
 * so the shared webview bundle works unchanged.
 */
class MessageHandler(
    private val project: Project,
    private val session: WaveSession,
    /**
     * The shared `wave --stdio` connection used by RPCs that must work with **no active
     * chat session** — the settings tab opens before any session exists (spec
     * memory-management「设置页三档记忆编辑器」场景 5). Defaults to the project's backend
     * service (same client every session in this project rides on); a seam so the unit
     * test can hand over its fake CLI instead of the real backend's downloader.
     */
    private val utilityClient: suspend () -> StdioClient = {
        WaveBackendService.getInstance(project).ensureClient().first
    },
    private val postMessage: (command: String, JsonObject) -> Unit,
) {
    private val LOG = logger<MessageHandler>()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** Returns true if the command was handled. */
    fun handle(message: JsonObject): Boolean {
        val command = message["command"]?.jsonPrimitive?.content ?: return false
        scope.launch {
            try {
                dispatch(command, message)
            } catch (e: Exception) {
                LOG.warn("Handler error for '$command': ${e.message}", e)
            }
        }
        return true
    }

    /**
     * True while the current session has any background task (shell/subagent/
     * workflow) still running. Blocks in-place session switches (clearChat /
     * restoreSession) — mirror of the webview guard (session-management.md 场景 6/7).
     */
    private fun hasRunningBackgroundTask(): Boolean {
        val tasks = session.backgroundTasks as? JsonArray ?: return false
        return tasks.any { it.jsonObject["status"]?.jsonPrimitive?.content == "running" }
    }

    private suspend fun dispatch(command: String, msg: JsonObject) {
        when (command) {
            "webviewReady" -> handleWebviewReady()
            "sendMessage" -> {
                val text = msg["text"]?.jsonPrimitive?.content ?: ""
                val force = msg["force"]?.jsonPrimitive?.content?.toBoolean() ?: false
                val images = msg["images"]
                val agent = session.agent
                if (agent != null) {
                    if (text.startsWith("!")) agent.bang(text.substring(1))
                    else agent.sendMessage(text, images, force)
                } else {
                    LOG.warn("sendMessage but session.agent is null (not initialized?)")
                }
            }
            "clearChat" -> {
                // 插件端单会话原地清空：压缩进行中或存在正在运行的后台任务时静默忽略。
                // webview 已禁用按钮/忽略触发，此为覆盖「通知在途」竞态窗口与其它调用
                // 方的 host 侧双防线（spec session-management.md「插件端聊天头部」
                // 场景 6/7；压缩中清空会让压缩摘要写进清空后的新会话 —— spec
                // message-compact.md「压缩期间的会话保护」）。
                if (session.isCompacting || hasRunningBackgroundTask()) return
                session.agent?.let {
                    it.clearMessages()
                    if (session.messageQueue != null) {
                        // abort any queued
                    }
                }
                // Pull the (now empty) list server-side and push it back as the
                // response — mirrors VSCE chatSession.clearChat (getMessages pull).
                session.pullAndPushMessages()
                postMessage("updateQueue", buildJsonObject { put("queue", JsonArray(emptyList())) })
            }
            "compact" -> {
                val customInstructions = msg["customInstructions"]?.jsonPrimitive?.content
                session.agent?.compact(customInstructions)
            }
            // 插件就地重载：不重建 agent，只让宿主把磁盘上的插件状态换装进当前 CLI
            // 进程内的 live 会话（spec plugin「插件变更的就地重载」）。RPC 一次覆盖
            // 该进程的全部会话。
            "reloadPlugins" -> {
                try {
                    val result = session.agent?.reloadPlugins()?.jsonObject
                    val failures = result?.get("failures")?.jsonArray ?: JsonArray(emptyList())
                    if (failures.isEmpty()) {
                        IdeService.showInfo(project, PLUGIN_RELOADED_MESSAGE)
                    } else {
                        val detail = failures.joinToString("；") { failure ->
                            val obj = failure.jsonObject
                            val path = obj["path"]?.jsonPrimitive?.contentOrNull ?: ""
                            val error = obj["error"]?.jsonPrimitive?.contentOrNull ?: ""
                            "$path: $error"
                        }
                        IdeService.showInfo(
                            project,
                            "${PLUGIN_RELOADED_MESSAGE}部分插件加载失败：$detail",
                        )
                    }
                } catch (e: StdioClientException) {
                    LOG.warn("reloadPlugins failed: ${e.message}")
                    IdeService.showError(project, "插件重载失败: ${e.message}")
                }
            }
            // 中断 = 这一轮作废，挂在它身上的待确认也一起作废（spec
            // ui/confirm-ui.md 边界「中断本轮之后那张卡会残留吗」）：卡片现在是
            // 消息流里的一行，不撤就是一张「本轮已经结束、卡还在等」的僵尸卡。
            "abortMessage" -> {
                PermissionFlow.dropAllPending(session)
                session.agent?.abortMessage()
            }
            // /remote-control 弹窗（手机接管本机会话）。问的是**本会话自己的**
            // `wave --stdio` 子进程 —— 会话在哪个进程里，就由哪个进程去连 relay，
            // 宿主只把子进程给的快照转发回弹窗。
            //
            // 失败一律回 error 字段，不伪造成 `state:"error"` 快照：最常见的是子
            // 进程没开 `enableRemoteControl`，错误原文里就带该键名与提示，弹窗照登。
            "remoteControl" -> {
                val action = msg["action"]?.jsonPrimitive?.content ?: "status"
                val name = msg["name"]?.jsonPrimitive?.contentOrNull
                val requestId = msg["requestId"]?.jsonPrimitive?.content ?: return
                var snapshot: JsonElement? = null
                var error: String? = null
                val agent = session.agent
                if (agent == null) {
                    error = "会话尚未就绪，请稍后再试"
                } else {
                    try {
                        // 刻意用 if/else 而不是内层 `when (action)`：audit-webview-commands
                        // 用 `^\s*"x" ->` 扫本文件的路由 when，内层 when 的分支会被当成
                        // 「宿主处理了 webview 永不发送的命令 xxx」而判死注册（实测踩到）。
                        snapshot = if (action == "connect") {
                            agent.remoteControlConnect(name)
                        } else if (action == "disconnect") {
                            agent.remoteControlDisconnect()
                        } else {
                            agent.remoteControlStatus()
                        }
                    } catch (e: StdioClientException) {
                        error = e.message ?: "远程控制调用失败"
                    }
                }
                postMessage("remoteControlResponse", buildJsonObject {
                    put("requestId", requestId)
                    if (snapshot != null) put("snapshot", snapshot)
                    if (error != null) put("error", error)
                })
            }
            "setPermissionMode" -> {
                val mode = msg["mode"]?.jsonPrimitive?.content ?: "default"
                // 会话还没就绪时这次选择要先记着（见 WaveSession.setPermissionMode），
                // 别静默丢掉。
                session.setPermissionMode(mode)
            }
            "deleteQueuedMessage" -> {
                val index = msg["index"]?.jsonPrimitive?.content?.toIntOrNull() ?: 0
                session.agent?.deleteQueuedMessage(index)
            }
            "updateQueuedMessage" -> {
                val id = msg["id"]?.jsonPrimitive?.content ?: return
                val text = msg["text"]?.jsonPrimitive?.content ?: ""
                val images = msg["images"]
                val ok = session.agent?.updateQueuedMessage(id, text, images) ?: false
                if (!ok) {
                    postMessage("updateQueuedMessageMissing", buildJsonObject { put("id", id) })
                }
            }
            "deleteQueuedMessageById" -> {
                val id = msg["id"]?.jsonPrimitive?.content ?: return
                session.agent?.deleteQueuedMessageById(id)
            }
            "restoreSession" -> {
                // 同 clearChat 守卫：压缩进行中或后台任务运行期间禁止原地恢复历史会话。
                if (session.isCompacting || hasRunningBackgroundTask()) return
                val sid = msg["sessionId"]?.jsonPrimitive?.content ?: return
                session.agent?.restoreSession(sid)
                // Pull the restored messages and push them back (no more full-snapshot
                // push from the server; the host pulls on demand — VSCE restoreSession).
                session.pullAndPushMessages()
            }
            // 会话自定义标题（spec ui/session-management.md「会话自定义标题（重命名）」）：
            // 插件端唯一入口是聊天面板头部标题，目标恒为当前会话。标题写进会话自己的
            // JSONL 文件（跨宿主共享），成功后把新标题推回界面（头部 + 会话列表）；
            // 失败回 ok:false，界面据此回滚乐观标题（VSCE renameSession 同款）。
            "renameSession" -> {
                val sid = msg["sessionId"]?.jsonPrimitive?.content ?: return
                val title = msg["title"]?.jsonPrimitive?.content ?: ""
                val requestId = msg["requestId"]?.jsonPrimitive?.content ?: ""
                val trimmed = title.trim()
                val reply = { ok: Boolean, error: String? ->
                    postMessage("sessionRenamed", buildJsonObject {
                        put("requestId", requestId)
                        put("sessionId", sid)
                        put("title", trimmed)
                        put("ok", ok)
                        if (error != null) put("error", error)
                    })
                }
                // 空标题不是「清除标题」的信号（spec 场景 7）。
                if (trimmed.isEmpty()) {
                    reply(false, "标题不能为空")
                    return
                }
                val agent = session.agent
                // 头部显示的是当前会话；请求途中被切换则宁可失败也不改名到别的会话。
                if (agent == null || agent.sessionId != sid) {
                    reply(false, "会话已切换，请重试")
                    return
                }
                try {
                    agent.renameSession(trimmed)
                } catch (e: StdioClientException) {
                    LOG.warn("renameSession failed: ${e.message}")
                    reply(false, e.message ?: "重命名失败")
                    return
                }
                postMessage("updateCurrentSession", buildJsonObject {
                    put("session", buildJsonObject {
                        put("id", agent.sessionId)
                        put("sessionType", "main")
                        put("workdir", agent.sessionCwd ?: agent.currentWorkdir ?: "")
                        put("lastActiveAt", java.time.Instant.now().toString())
                        put("latestTotalTokens", agent.latestTotalTokens)
                        put("customTitle", trimmed)
                    })
                })
                session.refreshSessions()
                reply(true, null)
            }
            "confirmationResponse" -> {
                val confirmationId = msg["confirmationId"]?.jsonPrimitive?.content ?: return
                val approved = msg["approved"]?.jsonPrimitive?.content?.toBoolean() ?: false
                val decision = msg["decision"] as? JsonObject
                PermissionFlow.resolveConfirmation(session, confirmationId, approved, decision)
            }
            "getConfiguration" -> postConfigurationResponse()
            "updateConfiguration" -> {
                val data = msg["configurationData"]?.jsonObject ?: return
                try {
                    // 用户偏好（语言 / 上下文长度 / 自动记忆开关与频率）写用户级
                    // `~/.wave/settings.json`（经 CLI 进程），由 SDK 实时重载在**下一轮
                    // 对话**生效——保存不重建会话（spec agent-config「设置实时重载」/
                    // 「配置变更不再需要重建会话」场景 1–2）。模型经底栏模型选择器
                    // 走宿主 RPC、服务地址随 authStatusResponse 下发，都不落宿主存储。
                    writeUserSettings(data)
                    // 成功**不弹提示**（spec「设置页反馈语义」）：即时提交下控件的
                    // 新状态就是回执，逐次弹「保存成功」只会淹掉失败提示。
                    // 回发新配置刷新设置页展示值（用户偏好经 CLI 回读），同一条也推给
                    // 聊天 webview —— 那边靠它换聚焦视图档位（见 postConfigurationResponse）。
                    postConfigurationResponse(echoToChat = true)
                    postMessage("configurationUpdated", JsonObject(emptyMap()))
                    postMessage("focusInput", JsonObject(emptyMap()))
                    postMessage("scrollToBottom", JsonObject(emptyMap()))
                } catch (e: Exception) {
                    LOG.warn("updateConfiguration failed: ${e.message}", e)
                    // 失败提示要**具名**（spec「设置页反馈语义」）：即时提交没有保存
                    // 动作可回溯，光说「保存失败」用户不知道是哪个控件没生效。**不给
                    // 「打开设置文件」之类的动作**：失败原因是权限/磁盘/远端连接，打开
                    // 那份文件帮不上忙，真正的补救是界面已回滚到生效值（2026-11-04 拍板）。
                    IdeService.showError(
                        project,
                        "设置未写入「${describeUserPreferencePatch(data)}」：${e.message}",
                    )
                    postMessage("configurationError", buildJsonObject {
                        put("error", "Failed to save configuration: ${e.message}")
                    })
                }
            }
            // Settings tab (editor-area webview): open/focus it (spec 场景 10). Sent by the chat
            // webview's handleOpenSettings plugin branch (ChatApp.tsx) and by the settings tab's own
            // webview to re-focus; mirrors VSCE messageHandler.ts:139-141 → context.openSettings().
            // nav（"subagents" | "skills"）由 /agents、/skills 斜杠命令携带，随 settingsState 下发。
            "openSettings" -> WavePanelHolder.getInstance(project)
                .openSettings(msg["nav"]?.jsonPrimitive?.contentOrNull)
            // Settings tab webview close button; mirrors VSCE handleSettingsMessage → closeSettings.
            "closeSettings" -> WavePanelHolder.getInstance(project).closeSettings()
            // Settings tab「新建/编辑」预填提示词 → 关闭设置 tab 后转发给聊天 webview，
            // ChatApp 收到 prefillPrompt 后 loadDraft（spec：AI 对话框在当前会话继续）。
            "prefillPrompt" -> {
                val prompt = msg["prompt"]?.jsonPrimitive?.content ?: return
                WavePanelHolder.getInstance(project).closeSettings()
                WavePanelHolder.getInstance(project).panel?.postMessage(
                    "prefillPrompt",
                    buildJsonObject { put("prompt", prompt) },
                )
            }
            "updateInputContent" -> {
                session.inputContent = msg["content"]?.jsonPrimitive?.content ?: ""
            }
            "requestSlashCommands" -> {
                val filterText = msg["filterText"]?.jsonPrimitive?.content ?: ""
                handleSlashCommands(filterText)
            }
            "planCommand" -> {
                val args = msg["args"]?.jsonPrimitive?.content
                handlePlanCommand(args)
            }

            // ── Session list ───────────────────────────────────────────
            // VSCE chatProvider.ts:368 → updateSessions { sessions }
            "listSessions" -> session.refreshSessions()

            // ── Rewind ─────────────────────────────────────────────────
            // VSCE :199 → modal warning, rewind, handleWebviewReady, focusInput, scrollToBottom
            "rewindToMessage" -> {
                val messageId = msg["messageId"]?.jsonPrimitive?.content ?: return
                val requestId = msg["requestId"]?.jsonPrimitive?.contentOrNull
                handleRewindToMessage(messageId, requestId)
            }
            "listRewindCheckpoints" -> handleListRewindCheckpoints()
            // ── Fork ───────────────────────────────────────────────────
            // 与 rewind 同一条收尾路线：切会话 → 首屏重拉 → focusInput + scrollToBottom。
            "forkSession" -> {
                // 没有切点是合法输入：输入框里的 `/branch` 从末尾整段复制
                // （spec commands/branch-command.md「在界面里也能整段另开一条」）。
                val messageId = msg["messageId"]?.jsonPrimitive?.contentOrNull
                val requestId = msg["requestId"]?.jsonPrimitive?.contentOrNull
                handleForkSession(messageId, requestId)
            }
            "loadEarlierMessages" -> {
                val before = msg["before"]?.jsonPrimitive?.contentOrNull ?: return
                val requestId = msg["requestId"]?.jsonPrimitive?.contentOrNull ?: return
                handleLoadEarlierMessages(before, requestId, msg["limit"]?.jsonPrimitive?.intOrNull)
            }
            // 滚动条刻度的两个数据面（spec ui/transcript-outline.md「刻度覆盖整条
            // 会话」）：索引只有 id + 文本首段；点在还没加载的刻度上时按从锚点往后
            // 的一页取，回包整表替换当前窗口。
            "getTranscriptOutline" -> {
                val requestId = msg["requestId"]?.jsonPrimitive?.contentOrNull ?: return
                handleGetTranscriptOutline(requestId)
            }
            "loadMessagePage" -> {
                val from = msg["from"]?.jsonPrimitive?.contentOrNull
                val requestId = msg["requestId"]?.jsonPrimitive?.contentOrNull ?: return
                handleLoadMessagePage(from, requestId)
            }
            "getConfiguredModels" -> handleGetConfiguredModels()
            "setModel" -> {
                val model = msg["model"]?.jsonPrimitive?.content ?: return
                handleSetModel(model)
            }
            "askBtw" -> {
                val question = msg["question"]?.jsonPrimitive?.content ?: return
                handleAskBtw(
                    question,
                    msg["history"],
                    msg["requestId"]?.jsonPrimitive?.contentOrNull,
                    msg["segmentId"]?.jsonPrimitive?.contentOrNull,
                )
            }
            // 关闭一段侧聊（spec commands/btw-command.md「侧聊分段与上下文冻结」
            // 场景 6）：引擎侧释放该段冻结的父对话前缀、中止仍在途的那一轮。
            // 无回执——界面已丢弃该段，迟到的回包按 requestId 找不到归属自然丢弃。
            "closeBtw" -> {
                val segmentId = msg["segmentId"]?.jsonPrimitive?.content ?: return
                handleCloseBtw(segmentId)
            }

            // ── Prompt history ─────────────────────────────────────────
            // VSCE :137/:171 → historyResponse { requestId, history }
            // requestId 归属键：请求原样带回（webview 过期即弃）
            "requestHistory" -> {
                val requestId = msg["requestId"]?.jsonPrimitive?.content ?: ""
                val history = try {
                    session.agent?.getPromptHistory()?.jsonObject?.get("history") ?: JsonArray(emptyList())
                } catch (e: StdioClientException) {
                    LOG.warn("getPromptHistory failed: ${e.message}")
                    postMessage("historyError", buildJsonObject { put("error", "获取历史记录失败: ${e.message}") })
                    return
                }
                postMessage("historyResponse", buildJsonObject {
                    put("requestId", requestId)
                    put("history", history)
                })
            }
            // VSCE :140/:185 → historyResponse { requestId, history }
            "searchHistory" -> {
                val query = msg["query"]?.jsonPrimitive?.content ?: ""
                val requestId = msg["requestId"]?.jsonPrimitive?.content ?: ""
                val history = try {
                    session.agent?.searchPromptHistory(query)?.jsonObject?.get("history") ?: JsonArray(emptyList())
                } catch (e: StdioClientException) {
                    LOG.warn("searchPromptHistory failed: ${e.message}")
                    postMessage("historyError", buildJsonObject { put("error", "搜索历史记录失败: ${e.message}") })
                    return
                }
                postMessage("historyResponse", buildJsonObject {
                    put("requestId", requestId)
                    put("history", history)
                })
            }

            // ── File suggestions ───────────────────────────────────────
            // VSCE :61/:463 → fileSuggestionsResponse { suggestions, filterText, requestId }
            // ── IDE 上下文（@终端 / @问题）──────────────────────────
            // VSCE messageHandler requestIdeContext → ideContextResponse。
            // 内容在发送那一刻取一次，webview 拼进用户消息正文（spec
            // ui/ide-context-mentions.md）：读不到也回包（ok=false + reason），
            // 消息照常发出。
            "requestIdeContext" -> {
                val requestId = msg["requestId"]?.jsonPrimitive?.content ?: ""
                val providers = msg["providers"]?.jsonArray
                    ?.mapNotNull { it.jsonPrimitive.contentOrNull }
                    ?: emptyList()
                val results = try {
                    IdeContextReader(project).read(providers)
                } catch (e: Exception) {
                    LOG.warn("requestIdeContext failed: ${e.message}", e)
                    JsonArray(
                        providers.map { provider ->
                            buildJsonObject {
                                put("provider", provider)
                                put("ok", false)
                                put("reason", "读取失败：${e.message ?: e.javaClass.simpleName}")
                            }
                        },
                    )
                }
                postMessage("ideContextResponse", buildJsonObject {
                    put("requestId", requestId)
                    put("results", results)
                })
            }

            "requestFileSuggestions" -> {
                val filterText = msg["filterText"]?.jsonPrimitive?.content ?: ""
                val requestId = msg["requestId"]?.jsonPrimitive?.content ?: ""
                try {
                    val workdir = currentWorkdir()
                    // 子代理条目（spec multi-agent/subagent.md「显式子代理调用」）：
                    // 与文件建议同一条回包、排在前面；名字/描述的过滤在 webview 做。
                    // 读不到就只给文件建议，不让整条请求失败。
                    val agentItems: List<JsonObject> = try {
                        val configurations = session.agent
                            ?.getSubagentConfigurations()
                            ?.jsonObject?.get("configurations")?.jsonArray
                            ?: JsonArray(emptyList())
                        configurations.map { it.jsonObject }.map { configuration ->
                            val name = configuration["name"]?.jsonPrimitive?.content ?: ""
                            buildJsonObject {
                                put("path", "agent:$name")
                                put("relativePath", "")
                                put("name", name)
                                put("extension", "")
                                put("icon", "codicon-hubot")
                                put("isDirectory", false)
                                put("agentName", name)
                                put(
                                    "agentDescription",
                                    configuration["description"]?.jsonPrimitive?.content ?: "",
                                )
                            }
                        }
                    } catch (e: StdioClientException) {
                        LOG.warn("requestFileSuggestions agent items failed: ${e.message}")
                        emptyList()
                    }
                    val res = session.agent?.searchFiles(filterText, workdir)?.jsonObject
                    val files = res?.get("files")?.jsonArray ?: JsonArray(emptyList())
                    val items = files.map { it.jsonObject }.map { item ->
                        val relativePath = item["path"]?.jsonPrimitive?.content ?: ""
                        val fullPath = if (relativePath.isEmpty()) workdir else "$workdir/$relativePath"
                        val normalized = relativePath.trimEnd('/')
                        val name = normalized.substringAfterLast('/')
                        val isDir = item["type"]?.jsonPrimitive?.content == "directory"
                        buildJsonObject {
                            put("path", fullPath)
                            put("relativePath", relativePath)
                            put("name", name)
                            put("extension", name.substringAfterLast('.', ""))
                            put("icon", if (isDir) "codicon-folder" else "codicon-file")
                            put("isDirectory", isDir)
                        }
                    }
                    postMessage("fileSuggestionsResponse", buildJsonObject {
                        put("suggestions", JsonArray(agentItems + items))
                        put("filterText", filterText)
                        put("requestId", requestId)
                    })
                } catch (e: StdioClientException) {
                    LOG.warn("requestFileSuggestions failed: ${e.message}")
                    postMessage("fileSuggestionsError", buildJsonObject {
                        put("error", "获取文件建议失败: ${e.message}")
                        put("requestId", requestId)
                    })
                }
            }

            // ── Upload files to artifacts ──────────────────────────────
            // VSCE :77/:483 → uploadSuccess { uploadedFiles, message } / uploadError { errors, message }
            "uploadFilesToArtifacts" -> {
                val files = msg["files"]?.jsonArray ?: JsonArray(emptyList())
                val uploaded = mutableListOf<IdeService.UploadedFile>()
                for (f in files) {
                    val o = f.jsonObject
                    val name = o["name"]?.jsonPrimitive?.content ?: continue
                    val dataEl = o["data"]
                    val bytes = decodeFileData(dataEl)
                    uploaded.add(IdeService.UploadedFile(name, bytes))
                }
                val result = IdeService.uploadFilesToArtifacts(uploaded)
                if (result.uploadedFiles.isNotEmpty()) {
                    postMessage("uploadSuccess", buildJsonObject {
                        put("uploadedFiles", JsonArray(result.uploadedFiles.map { JsonPrimitive(it) }))
                        put("message", "成功上传 ${result.uploadedFiles.size} 个文件到临时目录")
                    })
                }
                if (result.errors.isNotEmpty()) {
                    postMessage("uploadError", buildJsonObject {
                        put("errors", JsonArray(result.errors.map { JsonPrimitive(it) }))
                        put("message", "部分文件上传失败: ${result.errors.size} 个错误")
                    })
                }
            }

            // ── IDE actions ────────────────────────────────────────────
            // VSCE :80 → vscode.window.showErrorMessage(message)
            "showError" -> {
                val message = msg["message"]?.jsonPrimitive?.content ?: ""
                IdeService.showError(project, message)
            }
            // VSCE :128/:221 → open file + selection
            "openFile" -> IdeService.openFile(project, msg)
            // VSCE :131/:241 → preview image
            "previewImage" -> IdeService.previewImage(project, msg)
            // VSCE :133 → open external URL in system browser
            "openExternal" -> IdeService.openExternal(project, msg)

            // ── Plugins ────────────────────────────────────────────────
            // VSCE :98/:256 → listPluginsResponse { plugins }
            "listPlugins" -> {
                val plugins = try {
                    session.agent?.listPlugins(currentWorkdir())?.jsonObject?.get("plugins") ?: JsonArray(emptyList())
                } catch (e: StdioClientException) {
                    LOG.warn("listPlugins failed: ${e.message}")
                    JsonArray(emptyList())
                }
                postMessage("listPluginsResponse", buildJsonObject {
                    put("plugins", plugins)
                    // anchorWorkdir = 锚点工程（spec ecosystem/plugin A-018）：插件端
                    // 即当前工程目录，弹窗的 project / local 两档据此标明写进哪个工程。
                    put("anchorWorkdir", currentWorkdir())
                })
            }
            // VSCE :101/:262 → install, show info, reload list, updateAllSessionsConfig
            "installPlugin" -> handlePluginMutation(command, msg) { id, scope ->
                session.agent?.installPlugin(id, currentWorkdir(), scope)
            }
            // VSCE :104/:276
            "enablePlugin" -> handlePluginMutation(command, msg) { id, scope ->
                session.agent?.enablePlugin(id, currentWorkdir(), scope)
            }
            // VSCE :107/:289
            "disablePlugin" -> handlePluginMutation(command, msg) { id, scope ->
                session.agent?.disablePlugin(id, currentWorkdir(), scope)
            }
            // Read merged enabledPlugins (.wave/settings.json) for the 项目设置 tab.
            // Unlike enable/disable, this persists-only and does NOT reload the agent.
            // workdir 归属键：请求所用 workdir 恒回带（webview 过期即弃 + 键控缓存）。
            "getProjectSettings" -> {
                val workdir = currentWorkdir()
                val enabledPlugins = try {
                    session.agent?.getProjectSettings(workdir)?.jsonObject?.get("enabledPlugins") ?: JsonObject(emptyMap())
                } catch (e: StdioClientException) {
                    LOG.warn("getProjectSettings failed: ${e.message}")
                    JsonObject(emptyMap())
                }
                postMessage("projectSettings", buildJsonObject {
                    put("enabledPlugins", enabledPlugins)
                    put("workdir", workdir ?: "")
                })
            }
            // Settings page hooks read-only view: fetch scope-scoped settings.json hooks.
            "getHooksConfig" -> {
                val scope = msg["scope"]?.jsonPrimitive?.content
                val result = try {
                    session.agent?.getHooksConfig(scope, currentWorkdir())
                } catch (e: StdioClientException) {
                    LOG.warn("getHooksConfig failed: ${e.message}")
                    null
                }
                postMessage(
                    "hooksConfigResponse",
                    buildJsonObject {
                        put("scope", scope ?: "user")
                        put("hooks", result?.jsonObject?.get("hooks") ?: JsonNull)
                    },
                )
            }
            // Settings page MCP read-only view: fetch scope-scoped mcp.json config.
            // Runtime status still comes from the existing getMcpServers RPC.
            "getMcpConfig" -> {
                val scope = msg["scope"]?.jsonPrimitive?.content
                val result = try {
                    session.agent?.getMcpConfig(scope, currentWorkdir())
                } catch (e: StdioClientException) {
                    LOG.warn("getMcpConfig failed: ${e.message}")
                    null
                }
                postMessage(
                    "mcpConfigResponse",
                    buildJsonObject {
                        put("scope", scope ?: "user")
                        put("mcpServers", result?.jsonObject?.get("mcpServers") ?: JsonObject(emptyMap()))
                    },
                )
            }
            // Toggle a builtin plugin (e.g. SDD) in project settings. Same restart path as
            // handlePluginMutation: persist, then reload the agent so changes apply immediately.
            "setBuiltinPluginEnabled" -> {
                val pluginId = msg["pluginId"]?.jsonPrimitive?.content ?: return
                val enabled = msg["enabled"]?.jsonPrimitive?.content?.toBoolean() ?: false
                val scope = msg["scope"]?.jsonPrimitive?.content
                val workdir = currentWorkdir()
                val enabledPlugins = try {
                    session.agent?.setBuiltinPluginEnabled(pluginId, enabled, workdir, scope)?.jsonObject?.get("enabledPlugins")
                } catch (e: StdioClientException) {
                    LOG.warn("setBuiltinPluginEnabled failed: ${e.message}")
                    IdeService.showError(project, "修改项目设置失败: ${e.message}")
                    null
                }
                if (enabledPlugins != null) {
                    postMessage("projectSettings", buildJsonObject {
                        put("enabledPlugins", enabledPlugins)
                        put("workdir", workdir ?: "")
                    })
                    // 内置插件开关同样不再重建会话：只提示一次，由 /reload-plugins 就地生效。
                    IdeService.showInfo(project, PLUGIN_CHANGE_PENDING_MESSAGE)
                }
            }
            // VSCE :110/:302；只卸载指定作用域（spec plugin A-015），scope 为空时
            // 由 SDK 按当前目录探测生效作用域。
            "uninstallPlugin" -> handlePluginMutation(command, msg) { id, scope ->
                session.agent?.uninstallPlugin(id, currentWorkdir(), scope)
            }
            // VSCE :113/:316
            "updatePlugin" -> handlePluginMutation(command, msg) { id, _ ->
                session.agent?.updatePlugin(id, currentWorkdir())
            }
            // 更换安装作用域（设置页插件市场）：清各作用域启用记录 + 在目标作用域启用
            "setPluginScope" -> handlePluginMutation(command, msg) { id, scope ->
                if (scope == null) null else session.agent?.setPluginScope(id, scope, currentWorkdir())
            }
            // 新建市场「本地路径」：IDE 原生目录选择器，选定即把 path 回给 webview
            // （webview 再发 addMarketplace，走统一的新增/报错路径）。
            "selectPluginMarketFolder" -> {
                val requestId = msg["requestId"]?.jsonPrimitive?.content ?: return
                val path = choosePluginMarketFolder()
                postMessage("pluginMarketFolderSelected", buildJsonObject {
                    put("requestId", requestId)
                    if (path != null) put("path", path)
                })
            }

            // ── Marketplaces ───────────────────────────────────────────
            // VSCE :116/:333 → listMarketplacesResponse { marketplaces }
            "listMarketplaces" -> {
                val marketplaces = try {
                    session.agent?.listMarketplaces(currentWorkdir()) ?: JsonObject(emptyMap())
                } catch (e: StdioClientException) {
                    LOG.warn("listMarketplaces failed: ${e.message}")
                    JsonObject(emptyMap())
                }
                postMessage("listMarketplacesResponse", buildJsonObject { put("marketplaces", marketplaces) })
            }
            // VSCE :116/:333 → 打开插件市场界面时的后台清单刷新：只拉各市场检出、
            // 不升级任何插件（spec 插件市场 A-013 场景 5）。失败静默记日志、不打扰
            // 用户（场景 9），完成后补发两份最新列表并带 refreshed 标记（场景 2/12）。
            "refreshMarketplaces" -> {
                try {
                    session.agent?.refreshMarketplaces(currentWorkdir())
                } catch (e: StdioClientException) {
                    LOG.warn("refreshMarketplaces failed: ${e.message}")
                }
                postListMarketplaces(refreshed = true)
                postListPlugins(refreshed = true)
            }
            // VSCE :119/:339 → add, show info, reload list（插件按市场组织，市场增减
            // 会改变插件集合 → 插件列表一并刷新）
            "addMarketplace" -> {
                val input = msg["input"]?.jsonPrimitive?.content ?: return
                try {
                    val result = session.agent?.addMarketplace(input, currentWorkdir())
                    postListMarketplaces()
                    postListPlugins()
                    val name = (result as? JsonObject)?.get("name")?.jsonPrimitive?.contentOrNull ?: ""
                    IdeService.showInfo(project, "已添加市场「$name」")
                } catch (e: StdioClientException) {
                    LOG.warn("addMarketplace failed: ${e.message}")
                    IdeService.showError(project, "添加市场失败: ${e.message}")
                }
            }
            // VSCE :122/:349 → remove, show info, reload list
            "removeMarketplace" -> {
                val name = msg["name"]?.jsonPrimitive?.content ?: return
                try {
                    session.agent?.removeMarketplace(name, currentWorkdir())
                    postListMarketplaces()
                    postListPlugins()
                    // 成功反馈（spec 插件市场场景 20）：市场名取市场清单里的名字
                    IdeService.showInfo(project, "已移除市场「$name」")
                } catch (e: StdioClientException) {
                    LOG.warn("removeMarketplace failed: ${e.message}")
                    IdeService.showError(project, "移除市场失败: ${e.message}")
                }
            }
            // 批量更新插件：按当前清单升级该市场内已安装且有新版本的插件、不拉取
            // 检出（升级在 SDK 侧完成），返回实际升级数量（spec 插件市场 A-013
            // 场景 14；清单刷新由打开视图时的 refreshMarketplaces 承担）。
            "updateMarketplace" -> {
                val name = msg["name"]?.jsonPrimitive?.content
                try {
                    val result = session.agent?.updateMarketplace(currentWorkdir(), name)
                    val updated = result?.jsonObject?.get("updated")?.jsonPrimitive?.intOrNull ?: 0
                    postListMarketplaces()
                    postListPlugins()
                    val marketLabel = if (name != null) "「$name」" else "当前市场"
                    IdeService.showInfo(
                        project,
                        if (updated > 0) "${marketLabel}已更新 $updated 个插件" else "${marketLabel}已是最新",
                    )
                    // 批量更新同属插件变更：只有真的升级了插件才产生「待应用」信号
                    // （spec plugin「插件变更的就地重载」场景 1）。
                    if (updated > 0) {
                        IdeService.showInfo(project, PLUGIN_CHANGE_PENDING_MESSAGE)
                    }
                } catch (e: StdioClientException) {
                    LOG.warn("updateMarketplace failed: ${e.message}")
                    IdeService.showError(project, "更新市场失败: ${e.message}")
                }
            }

            // ── Auth ───────────────────────────────────────────────────
            // VSCE :143/:643 → authStatusResponse { isAuthenticated, user }
            "getAuthStatus" -> {
                // 凭据形态（spec desktop-account「认证方式」）：原样透传 CLI 算好的
                // { kind: sso|gateway|none, gateway? }，宿主不自己推断。
                var credential: JsonElement? = null
                val (authenticated, user, serverUrl) = try {
                    val res = session.agent?.getAuthStatus()?.jsonObject
                    val url = (res?.get("serverUrl") as? JsonPrimitive)?.contentOrNull ?: ""
                    credential = res?.get("credential")
                    Triple(
                        res?.get("isAuthenticated")?.jsonPrimitive?.content?.toBoolean() ?: false,
                        res?.get("user"),
                        url,
                    )
                } catch (e: StdioClientException) {
                    LOG.warn("getAuthStatus failed: ${e.message}")
                    Triple(false, null, "")
                }
                postMessage("authStatusResponse", buildJsonObject {
                    put("isAuthenticated", authenticated)
                    credential?.let { put("credential", it) }
                    // VSCE sends user: null on failure; send JsonNull to match.
                    put("user", user ?: JsonNull)
                    put("serverUrl", serverUrl)
                })
            }
            // VSCE :146/:664 → loginResponse { success, user } + updateAllSessionsConfig
            "login" -> {
                try {
                    val res = session.agent?.login()?.jsonObject
                    val user = res?.get("user")
                    postMessage("loginResponse", buildJsonObject {
                        put("success", true)
                        if (user != null) put("user", user)
                    })
                    reloadAgentConfig()
                } catch (e: StdioClientException) {
                    LOG.warn("login failed: ${e.message}")
                    // 登录失败原本只有回包、而 webview 只处理 success，失败对用户完全
                    // 静默；补一条 IDE 错误气泡。只取原因首行并截断——RPC 错误常带整段
                    // 堆栈，气泡里塞进去读不完（口径与 VSCE 一致）。
                    val reason = e.message?.lineSequence()?.firstOrNull()?.trim()
                        ?.takeIf { it.isNotEmpty() } ?: "未知错误"
                    IdeService.showError(
                        project,
                        "登录失败：" + if (reason.length > 200) reason.take(200) + "…" else reason,
                    )
                    postMessage("loginResponse", buildJsonObject {
                        put("success", false)
                        put("error", e.message ?: "登录失败")
                    })
                }
            }
            // VSCE :149/:691 → logoutResponse { success } + updateAllSessionsConfig
            "logout" -> {
                try {
                    session.agent?.logout()
                    postMessage("logoutResponse", buildJsonObject { put("success", true) })
                    reloadAgentConfig()
                } catch (e: StdioClientException) {
                    LOG.warn("logout failed: ${e.message}")
                    postMessage("logoutResponse", buildJsonObject {
                        put("success", false)
                        put("error", e.message ?: "登出失败")
                    })
                }
            }

            // ── AGENTS.md (memory files) ───────────────────────────────
            // VSCE messageHandler.ts → agentsContentResponse { scope, content,
            // path, exists, readable, hash, error? }
            "getAgentsContent" -> {
                val scope = msg["scope"]?.jsonPrimitive?.content ?: return
                val workdir = msg["workdir"]?.jsonPrimitive?.content
                try {
                    val result = readAgentsContent(scope, workdir)
                    postMessage("agentsContentResponse", buildJsonObject {
                        put("scope", scope)
                        put("content", (result["content"] as? JsonPrimitive)?.contentOrNull ?: "")
                        // 读状态原样透传（spec 场景 8/10）：字段在就照抄，`JsonNull`
                        // 也照抄 —— `hash: null` = 文件不存在，缺这个字段 = 没有状态
                        // 可给，两者语义不同。宿主不重算 hash、不改判定。
                        result.copyPresentFields(this, "path", "exists", "readable", "hash", "error")
                    })
                } catch (e: Exception) {
                    // 读失败**不许**静默回空串：用户会把「读不到」当成「文件是空的」，
                    // 接着点一次保存就把那份文件覆盖成空。回包仍要发（否则设置页的编辑器
                    // 停在「尚未加载」），但宿主同时给一条说得清的失败提示，并明说编辑器
                    // 里的空白不代表磁盘上的内容。
                    // 回包形状与 CLI 自己「读不到」（EACCES 等）时一致：exists 只是
                    // 占位，真正让编辑器只读并**禁止保存**的是 readable:false（spec
                    // 场景 10）。两个布尔值都得在 —— 缺了它们，webview 会把回包当成
                    // 「老宿主」并退回「可编辑、不校验」。
                    LOG.warn("getAgentsContent failed: ${e.message}")
                    IdeService.showError(
                        project,
                        "读取记忆文件失败：${failureReason(e)}（编辑器显示为空，不代表文件为空，请勿直接保存）",
                    )
                    postMessage("agentsContentResponse", buildJsonObject {
                        put("scope", scope)
                        put("content", "")
                        put("exists", true)
                        put("readable", false)
                        put("hash", JsonNull)
                        put("error", failureReason(e))
                    })
                }
            }
            // VSCE messageHandler.ts → agentsContentSaved { scope, ok, conflict?, error? }
            "setAgentsContent" -> {
                val scope = msg["scope"]?.jsonPrimitive?.content ?: return
                val content = msg["content"]?.jsonPrimitive?.content ?: ""
                val workdir = msg["workdir"]?.jsonPrimitive?.content
                // 三态并发令牌：字段缺失 → Kotlin null（不校验）；显式 null →
                // JsonNull（编辑时文件还不存在）；其余 → 字符串 hash。
                val expectedHash = msg["expectedHash"]
                try {
                    val result = writeAgentsContent(scope, content, workdir, expectedHash)
                    val conflict = (result["conflict"] as? JsonPrimitive)?.booleanOrNull == true
                    val ok = (result["ok"] as? JsonPrimitive)?.booleanOrNull != false
                    val reason = (result["error"] as? JsonPrimitive)?.contentOrNull
                    // 保存结果经宿主通知提示（spec「设置页反馈语义」）：冲突/失败的原因
                    // 是 CLI 给的，原样转述，不自己判「文件被改过」。
                    if (ok) {
                        IdeService.showInfo(project, "保存成功")
                    } else {
                        IdeService.showError(
                            project,
                            "保存失败：${reason ?: if (conflict) "文件已被外部改动" else "未知错误"}",
                        )
                    }
                    postMessage("agentsContentSaved", buildJsonObject {
                        put("scope", scope)
                        put("ok", ok)
                        result.copyPresentFields(this, "conflict", "error")
                    })
                } catch (e: Exception) {
                    // 失败文案要能让用户分清是「写盘失败」还是「读/连不上 CLI」——原因
                    // 原样带出来（权限、磁盘、远端连接），不笼统说「保存失败」。
                    LOG.warn("setAgentsContent failed: ${e.message}")
                    IdeService.showError(project, "保存失败：${failureReason(e)}")
                    postMessage("agentsContentSaved", buildJsonObject {
                        put("scope", scope)
                        put("ok", false)
                        put("error", failureReason(e))
                    })
                }
            }

            // ── Status ─────────────────────────────────────────────────
            // VSCE :152/:713 → statusResponse { version, sessionId, workdir, configurationData }
            "getStatus" -> {
                postMessage("statusResponse", buildJsonObject {
                    put("version", pluginVersion())
                    put("sessionId", session.sessionId ?: "")
                    put("workdir", currentWorkdir())
                    put("configurationData", configurationDataJson())
                })
            }

            // ── MCP servers ────────────────────────────────────────────
            // VSCE :155/:727 → mcpServersResponse { servers }
            "getMcpServers" -> {
                val servers = try {
                    session.agent?.getMcpServers()?.jsonObject?.get("servers") ?: JsonArray(emptyList())
                } catch (e: StdioClientException) {
                    LOG.warn("getMcpServers failed: ${e.message}")
                    JsonArray(emptyList())
                }
                postMessage("mcpServersResponse", buildJsonObject { put("servers", servers) })
            }
            "getSubagentConfigurations" -> {
                val configurations = try {
                    session.agent?.getSubagentConfigurations()?.jsonObject?.get("configurations") ?: JsonArray(emptyList())
                } catch (e: StdioClientException) {
                    LOG.warn("getSubagentConfigurations failed: ${e.message}")
                    JsonArray(emptyList())
                }
                postMessage("subagentConfigurationsResponse", buildJsonObject { put("configurations", configurations) })
            }
            "getSkillMetadata" -> {
                val skills = try {
                    session.agent?.getSkillMetadata()?.jsonObject?.get("skills") ?: JsonArray(emptyList())
                } catch (e: StdioClientException) {
                    LOG.warn("getSkillMetadata failed: ${e.message}")
                    JsonArray(emptyList())
                }
                postMessage("skillMetadataResponse", buildJsonObject { put("skills", skills) })
            }
            // `/context` 面板（spec commands/context-command.md）：转发本会话 agent
            // 算出的构成。失败回 error 而不是空数据 —— 空数据会把 0% 画成「你的
            // 上下文是空的」，而真实原因是这次 RPC 没成。
            "getContextBreakdown" -> {
                val requestId = msg["requestId"]?.jsonPrimitive?.contentOrNull ?: ""
                try {
                    val breakdown = session.agent?.getContextBreakdown()
                        ?: throw StdioClientException("No active session")
                    postMessage("contextBreakdownResponse", buildJsonObject {
                        put("requestId", requestId)
                        put("breakdown", breakdown)
                    })
                } catch (e: StdioClientException) {
                    LOG.warn("getContextBreakdown failed: ${e.message}")
                    postMessage("contextBreakdownResponse", buildJsonObject {
                        put("requestId", requestId)
                        put("error", e.message ?: "读取上下文失败")
                    })
                }
            }
            "getBackgroundTaskOutput" -> {
                val taskId = msg["taskId"]?.jsonPrimitive?.content ?: return
                val output = try {
                    session.agent?.getBackgroundTaskOutput(taskId)
                } catch (e: StdioClientException) {
                    LOG.warn("getBackgroundTaskOutput failed: ${e.message}")
                    JsonNull
                }
                postMessage("backgroundTaskOutput", buildJsonObject {
                    put("taskId", taskId)
                    put("output", output ?: JsonNull)
                })
            }
            "stopBackgroundTask" -> {
                val taskId = msg["taskId"]?.jsonPrimitive?.content ?: return
                val success = try {
                    session.agent?.stopBackgroundTask(taskId) ?: false
                } catch (e: StdioClientException) {
                    LOG.warn("stopBackgroundTask failed: ${e.message}")
                    false
                }
                postMessage("backgroundTaskStopped", buildJsonObject {
                    put("taskId", taskId)
                    put("success", success)
                })
            }
            // 流式期间 Ctrl+B：把前台任务转后台。回包语义同 VSCE chat 路由
            // (messageHandler.ts case "backgroundCurrentTask") 与 desktopHost.ts
            // —— 无 ack；任务状态随后经 updateBackgroundTasks/updateTasks 推送。
            "backgroundCurrentTask" -> {
                try {
                    session.agent?.backgroundCurrentTask()
                } catch (e: StdioClientException) {
                    LOG.warn("backgroundCurrentTask failed: ${e.message}")
                }
            }
            "getWorkflowRuns" -> {
                val runs = try {
                    session.agent?.getWorkflowRuns()
                } catch (e: StdioClientException) {
                    LOG.warn("getWorkflowRuns failed: ${e.message}")
                    JsonNull
                }
                postMessage("workflowRunsResponse", buildJsonObject { put("runs", runs ?: JsonNull) })
            }
            "getWorkflowAgentActivity" -> {
                val runId = msg["runId"]?.jsonPrimitive?.contentOrNull ?: return
                val agentIndex = msg["agentIndex"]?.jsonPrimitive?.intOrNull ?: return
                // 回包带上页面生成的 requestId：1.5 秒一次轮询，中途可以换 agent，
                // 晚到的旧回包由页面按它丢弃。
                val requestId = msg["requestId"]?.jsonPrimitive?.contentOrNull
                val activity = try {
                    session.agent?.getWorkflowAgentActivity(runId, agentIndex)
                } catch (e: StdioClientException) {
                    LOG.warn("getWorkflowAgentActivity failed: ${e.message}")
                    null
                }
                postMessage("workflowAgentActivity", buildJsonObject {
                    requestId?.let { put("requestId", it) }
                    put("runId", runId)
                    put("agentIndex", agentIndex)
                    // 读不到就是空串：契约里 activity 恒为字符串，页面据此显示「暂无活动」。
                    put("activity", activity ?: "")
                })
            }
            // ── 插件 mod（spec ecosystem/plugin-mods.md「在 IDE 插件里画」）──────
            // 与桌面端同一套协议、同一批消息名（`desktopMod*` 是历史命名，webview
            // 只认语义不认宿主）。插件端的 webview 与这条会话一一对应，所以回包里
            // 没有 paneId —— 归属键是 tab（`mod:<modId>:<paneId>`，与 webview 同一
            // 套写法，晚到的旧回包只能落回它自己的 tab）。
            "modPanelRender" -> {
                val payload = msg["payload"]?.jsonObject ?: return
                val modId = payload["modId"]?.jsonPrimitive?.contentOrNull ?: return
                val paneId = payload["paneId"]?.jsonPrimitive?.contentOrNull ?: return
                // 摆法与量到的版面事实都由 webview 现量（`placement` /
                // `bodyColumns` 进 `e.props`，`columns` / `rows` / `isFullscreen`
                // 进 `e.viewport`）；缺哪个就不发哪个，引擎按缺省值处理。
                val layout = buildJsonObject {
                    payload["placement"]?.jsonPrimitive?.contentOrNull?.let { put("placement", it) }
                    payload["isFullscreen"]?.jsonPrimitive?.booleanOrNull?.let { put("isFullscreen", it) }
                    payload["columns"]?.jsonPrimitive?.intOrNull?.let { put("columns", it) }
                    payload["rows"]?.jsonPrimitive?.intOrNull?.let { put("rows", it) }
                    payload["bodyColumns"]?.jsonPrimitive?.intOrNull?.let { put("bodyColumns", it) }
                }
                val result = try {
                    session.agent?.renderModPanel(modId, paneId, layout)?.jsonObject
                } catch (e: StdioClientException) {
                    LOG.warn("modPanelRender failed: ${e.message}")
                    null
                }
                if (result != null) {
                    postMessage("desktopModPanelRender", buildJsonObject {
                        put("tabId", "mod:$modId:$paneId")
                        put("revision", result["revision"] ?: JsonNull)
                        put("tree", result["tree"] ?: JsonNull)
                        put("error", result["error"] ?: JsonNull)
                    })
                }
            }
            "modPaneView" -> {
                // 这一端摊开的是哪个面板、键盘在哪个（spec「面板的显示与焦点」）：
                // 全量快照原样转交（`shown` / `focused` 各是一个 `{ modId, paneId }`
                // 或 null），引擎只存一组、后报的生效。
                val payload = msg["payload"]?.jsonObject ?: return
                try {
                    session.agent?.setModPaneView(buildJsonObject {
                        put("shown", payload["shown"] ?: JsonNull)
                        put("focused", payload["focused"] ?: JsonNull)
                    })
                } catch (e: StdioClientException) {
                    LOG.warn("modPaneView failed: ${e.message}")
                }
            }
            "modBandRender" -> {
                // 带与面板同一条口径：webview 量到的字符宽高原样转交（宿主不解释）。
                val metrics = buildJsonObject {
                    val payload = msg["payload"]?.jsonObject
                    payload?.get("columns")?.jsonPrimitive?.intOrNull?.let { put("columns", it) }
                    payload?.get("rows")?.jsonPrimitive?.intOrNull?.let { put("rows", it) }
                    payload?.get("bodyColumns")?.jsonPrimitive?.intOrNull?.let { put("bodyColumns", it) }
                    payload?.get("isFullscreen")?.jsonPrimitive?.booleanOrNull?.let { put("isFullscreen", it) }
                }
                val bands = try {
                    session.agent?.renderModBand(metrics) ?: JsonArray(emptyList())
                } catch (e: StdioClientException) {
                    LOG.warn("modBandRender failed: ${e.message}")
                    JsonArray(emptyList())
                }
                postMessage("desktopModBand", buildJsonObject { put("bands", bands) })
            }
            "modPromptHintRender" -> {
                // 输入框那行提示（spec「`PromptHint`：输入框那行提示」）：与带同一条
                // 拉取链路。载荷原样转交（`isDraft` / `isWorking` + 可选的量宽字段），
                // 回包只有一句文本（空串 = 没有 mod 说话）。
                val payload = msg["payload"]?.jsonObject ?: JsonObject(emptyMap())
                val text = try {
                    session.agent?.renderModPromptHint(payload) ?: JsonPrimitive("")
                } catch (e: StdioClientException) {
                    LOG.warn("modPromptHintRender failed: ${e.message}")
                    JsonPrimitive("")
                }
                // 归属键原样带回：草稿态连着来回时两笔请求会在途，webview 只认最新。
                postMessage("desktopModPromptHint", buildJsonObject {
                    msg["requestId"]?.let { put("requestId", it) }
                    put("text", text)
                })
            }
            // 面板/带里的一次交互：载荷原样退回 CLI 进程里那个 mod（宿主不解释
            // 字段 —— `paneId` 可能是带自己的固定值 `above-prompt`）。
            "modPanelEvent" -> {
                val payload = msg["payload"]?.jsonObject ?: return
                try {
                    session.agent?.sendModPanelEvent(payload)
                } catch (e: StdioClientException) {
                    LOG.warn("modPanelEvent failed: ${e.message}")
                }
            }
            // `$.prompt.fill` / `$.prompt.read` / `$.ui.copy` 三条回执：webview 作答
            // 之后原样交回，mod 那一侧才不至于等到超时。
            "modPromptFillResult" -> {
                val requestId = msg["requestId"]?.jsonPrimitive?.contentOrNull ?: return
                val filled = msg["filled"]?.jsonPrimitive?.booleanOrNull == true
                try {
                    session.agent?.resolveModPromptFill(requestId, filled)
                } catch (e: StdioClientException) {
                    LOG.warn("modPromptFillResult failed: ${e.message}")
                }
            }
            "modPromptReadResult" -> {
                val requestId = msg["requestId"]?.jsonPrimitive?.contentOrNull ?: return
                try {
                    session.agent?.resolveModPromptRead(
                        requestId,
                        msg["text"]?.jsonPrimitive?.contentOrNull ?: "",
                        msg["cursor"]?.jsonPrimitive?.intOrNull ?: 0,
                    )
                } catch (e: StdioClientException) {
                    LOG.warn("modPromptReadResult failed: ${e.message}")
                }
            }
            "modCopyResult" -> {
                val requestId = msg["requestId"]?.jsonPrimitive?.contentOrNull ?: return
                try {
                    session.agent?.resolveModCopy(
                        requestId,
                        msg["isCopied"]?.jsonPrimitive?.booleanOrNull == true,
                        msg["reason"]?.jsonPrimitive?.contentOrNull,
                    )
                } catch (e: StdioClientException) {
                    LOG.warn("modCopyResult failed: ${e.message}")
                }
            }
            // VSCE :158/:736 → connect; SDK onMcpServersChange pushes update
            "connectMcpServer" -> {
                val name = msg["serverName"]?.jsonPrimitive?.content ?: return
                try {
                    session.agent?.connectMcpServer(name)
                } catch (e: StdioClientException) {
                    LOG.warn("connectMcpServer failed: ${e.message}")
                    IdeService.showError(project, "连接 MCP 服务器失败: ${e.message}")
                }
            }
            // VSCE :161/:750 → disconnect; refresh afterwards — the SDK's
            // onMcpServersChange push may not fire on every path (early return /
            // teardown error), leaving the webview「断开中…」spinner stuck.
            "disconnectMcpServer" -> {
                val name = msg["serverName"]?.jsonPrimitive?.content ?: return
                try {
                    session.agent?.disconnectMcpServer(name)
                    val servers = session.agent?.getMcpServers()?.jsonObject?.get("servers") ?: JsonArray(emptyList())
                    postMessage("mcpServersResponse", buildJsonObject { put("servers", servers) })
                } catch (e: StdioClientException) {
                    LOG.warn("disconnectMcpServer failed: ${e.message}")
                    IdeService.showError(project, "断开 MCP 服务器失败: ${e.message}")
                }
            }
            // 授权交互（spec ecosystem/mcp.md「远程 MCP 服务器的 OAuth 授权」场景
            // 28）：粘贴回调 / 重新授权 / 清除授权。三条都落在这条会话自己的
            // agent 上 —— 回调端口属于它。
            "mcpCompleteAuth" -> {
                val name = msg["serverName"]?.jsonPrimitive?.content ?: return
                val value = msg["value"]?.jsonPrimitive?.content ?: return
                val agent = session.agent
                if (agent == null) {
                    IdeService.showError(project, "完成授权失败: 智能体未初始化")
                    return
                }
                try {
                    val result = agent.completeMcpAuthorization(name, value)
                    val error = result?.get("error")?.takeIf { it !is JsonNull }?.jsonPrimitive?.content
                    if (result?.get("ok")?.jsonPrimitive?.booleanOrNull != true && error != null) {
                        IdeService.showError(project, "授权未完成：$error")
                    }
                    val servers = agent.getMcpServers()?.jsonObject?.get("servers") ?: JsonArray(emptyList())
                    postMessage("mcpServersResponse", buildJsonObject { put("servers", servers) })
                } catch (e: StdioClientException) {
                    LOG.warn("mcpCompleteAuth failed: ${e.message}")
                    IdeService.showError(project, "完成授权失败: ${e.message}")
                }
            }
            "mcpReauthorize" -> {
                val name = msg["serverName"]?.jsonPrimitive?.content ?: return
                val agent = session.agent
                if (agent == null) {
                    IdeService.showError(project, "重新授权失败: 智能体未初始化")
                    return
                }
                try {
                    agent.reauthorizeMcpServer(name)
                    val servers = agent.getMcpServers()?.jsonObject?.get("servers") ?: JsonArray(emptyList())
                    postMessage("mcpServersResponse", buildJsonObject { put("servers", servers) })
                } catch (e: StdioClientException) {
                    LOG.warn("mcpReauthorize failed: ${e.message}")
                    IdeService.showError(project, "重新授权失败: ${e.message}")
                }
            }
            "mcpClearAuth" -> {
                val name = msg["serverName"]?.jsonPrimitive?.content ?: return
                val agent = session.agent
                if (agent == null) {
                    IdeService.showError(project, "清除授权失败: 智能体未初始化")
                    return
                }
                try {
                    val result = agent.clearMcpAuthorization(name)
                    val ok = result?.get("ok")?.jsonPrimitive?.booleanOrNull == true
                    val revoked = result?.get("revoked")?.jsonPrimitive?.booleanOrNull == true
                    val note = result?.get("note")?.takeIf { it !is JsonNull }?.jsonPrimitive?.content
                    val error = result?.get("error")?.takeIf { it !is JsonNull }?.jsonPrimitive?.content
                    // 只有授权服务器确认过的撤销才能说「已撤销」。
                    val message = when {
                        !ok -> "清除授权失败：${error ?: "未知错误"}"
                        revoked -> "已清除 MCP 服务器「$name」的授权，并在授权服务器上撤销了它"
                        else -> note ?: "已清除 MCP 服务器「$name」在本机的授权凭据"
                    }
                    if (ok) IdeService.showInfo(project, message) else IdeService.showError(project, message)
                    val servers = agent.getMcpServers()?.jsonObject?.get("servers") ?: JsonArray(emptyList())
                    postMessage("mcpServersResponse", buildJsonObject { put("servers", servers) })
                } catch (e: StdioClientException) {
                    LOG.warn("mcpClearAuth failed: ${e.message}")
                    IdeService.showError(project, "清除授权失败: ${e.message}")
                }
            }
            "getMcpConfigPaths" -> {
                val paths = try {
                    session.agent?.getMcpConfigPaths()?.jsonObject
                } catch (e: StdioClientException) {
                    LOG.warn("getMcpConfigPaths failed: ${e.message}")
                    null
                }
                postMessage("mcpConfigPathsResponse", buildJsonObject {
                    put("userPath", paths?.get("userPath") ?: JsonNull)
                    put("projectPath", paths?.get("projectPath") ?: JsonNull)
                })
            }
            "removeMcpServer" -> {
                val scope = msg["scope"]?.jsonPrimitive?.content ?: return
                val name = msg["serverName"]?.jsonPrimitive?.content ?: return
                val agent = session.agent
                if (agent == null) {
                    // 写操作需 live agent（spec「设置页反馈语义」）：无 agent 不得空转
                    IdeService.showError(project, "移除 MCP 服务器失败: 智能体未初始化")
                    return
                }
                try {
                    val ok = agent.removeMcpServer(scope, name)
                    if (ok) {
                        IdeService.showInfo(project, "已移除 MCP 服务器「$name」")
                    } else {
                        IdeService.showError(project, "移除 MCP 服务器失败: 未找到服务器「$name」或智能体未初始化")
                    }
                } catch (e: StdioClientException) {
                    LOG.warn("removeMcpServer failed: ${e.message}")
                    IdeService.showError(project, "移除 MCP 服务器失败: ${e.message}")
                }
            }
            "deleteSkill" -> {
                val name = msg["name"]?.jsonPrimitive?.content ?: return
                val agent = session.agent
                if (agent == null) {
                    IdeService.showError(project, "删除技能失败: 智能体未初始化")
                    return
                }
                try {
                    val ok = agent.deleteSkill(name)
                    if (ok) {
                        IdeService.showInfo(project, "已删除技能「$name」")
                    } else {
                        IdeService.showError(project, "删除技能失败: 未找到技能「$name」或智能体未初始化")
                    }
                } catch (e: StdioClientException) {
                    LOG.warn("deleteSkill failed: ${e.message}")
                    IdeService.showError(project, "删除技能失败: ${e.message}")
                }
            }
            "deleteSubagent" -> {
                val name = msg["name"]?.jsonPrimitive?.content ?: return
                val agent = session.agent
                if (agent == null) {
                    IdeService.showError(project, "删除子代理失败: 智能体未初始化")
                    return
                }
                try {
                    val ok = agent.deleteSubagent(name)
                    if (ok) {
                        IdeService.showInfo(project, "已删除子代理「$name」")
                    } else {
                        IdeService.showError(project, "删除子代理失败: 未找到子代理「$name」或智能体未初始化")
                    }
                } catch (e: StdioClientException) {
                    LOG.warn("deleteSubagent failed: ${e.message}")
                    IdeService.showError(project, "删除子代理失败: ${e.message}")
                }
            }
            "getHooksByScope" -> {
                val scope = msg["scope"]?.jsonPrimitive?.content ?: return
                val result = try {
                    session.agent?.getHooksByScope(scope)?.jsonObject
                } catch (e: StdioClientException) {
                    LOG.warn("getHooksByScope failed: ${e.message}")
                    null
                }
                val hooks = result?.get("hooks") ?: JsonObject(emptyMap())
                // 钩子所在 settings.json 的绝对路径（由 CLI 侧解析；设置页「编辑」
                // 用自身编辑器打开该文件——插件端无法展开 `~`）
                val configPath = result?.get("configPath")?.jsonPrimitive?.contentOrNull
                // scope 归属键：请求 scope 恒回带（webview 切 Tab 过期即弃）
                postMessage("hooksResponse", buildJsonObject {
                    put("scope", scope)
                    put("hooks", hooks)
                    put("configPath", configPath?.let { JsonPrimitive(it) } ?: JsonNull)
                })
            }
            "deleteHook" -> {
                val scope = msg["scope"]?.jsonPrimitive?.content ?: return
                val hookName = msg["hookName"]?.jsonPrimitive?.content ?: return
                val agent = session.agent
                if (agent == null) {
                    // deleteHook 无成功布尔（StdioAgent 仅抛错表示失败），无 agent 须显式防御
                    IdeService.showError(project, "删除钩子失败: 智能体未初始化")
                    return
                }
                try {
                    agent.deleteHook(scope, hookName)
                    IdeService.showInfo(project, "已删除钩子「$hookName」")
                    val result = agent.getHooksByScope(scope)?.jsonObject
                    val hooks = result?.get("hooks") ?: JsonObject(emptyMap())
                    val configPath = result?.get("configPath")?.jsonPrimitive?.contentOrNull
                    postMessage("hooksResponse", buildJsonObject {
                        put("scope", scope)
                        put("hooks", hooks)
                        put("configPath", configPath?.let { JsonPrimitive(it) } ?: JsonNull)
                    })
                } catch (e: StdioClientException) {
                    LOG.warn("deleteHook failed: ${e.message}")
                    IdeService.showError(project, "删除钩子失败: ${e.message}")
                }
            }

            // ── 输入框里的建议与焦点 ───────────────────────────────────
            // spec ecosystem/plugin-mods.md「输入框里的建议与焦点」：这三条是「mod 能
            // 看见用户正在输入框里做什么」的宿主侧三个端点。
            //
            // `modPromptEdit` 与另外两条方向相反 —— 宿主先说话，答案是插件改写后的草
            // 稿。**无论成败都要回包**：不回就等于让这次按键一直等回执。没有 agent
            // （初始化中/已销毁）或 RPC 失败时回原样，等于「这次编辑没被改写」，界面
            // 按本地结果继续。
            "modPromptEdit" -> {
                val requestId = (msg["requestId"] as? JsonPrimitive)?.contentOrNull
                val text = (msg["text"] as? JsonPrimitive)?.contentOrNull ?: ""
                val cursor = (msg["cursor"] as? JsonPrimitive)?.intOrNull
                // 偏移缺省按「插在末尾」算，与 CLI 侧同一套降级。
                val atEnd = text.length
                var answer: JsonObject? = null
                try {
                    answer = session.agent?.promptEdit(buildJsonObject {
                        // 粘贴、折起来的一串键没有「那一个按键」，缺省就不带这个字段。
                        msg["key"]?.takeIf { it !is JsonNull }?.let { put("key", it) }
                        put("text", text)
                        put("cursor", cursor ?: atEnd)
                        put("start", (msg["start"] as? JsonPrimitive)?.intOrNull ?: atEnd)
                        put("end", (msg["end"] as? JsonPrimitive)?.intOrNull ?: atEnd)
                        put("inputText", (msg["inputText"] as? JsonPrimitive)?.contentOrNull ?: "")
                    })
                } catch (e: StdioClientException) {
                    LOG.warn("promptEdit failed: ${e.message}")
                }
                val rewritten = answer
                postMessage("modPromptEditResult", buildJsonObject {
                    requestId?.let { put("requestId", it) }
                    put("text", (rewritten?.get("text") as? JsonPrimitive)?.contentOrNull ?: text)
                    put("cursor", (rewritten?.get("cursor") as? JsonPrimitive)?.intOrNull ?: (cursor ?: 0))
                })
            }
            // 建议摆没摆上的回执：只把在等回执的那个 mod 放行，无回包（mod 那边超时
            // 也会按 `{ isShown: false }` 收尾，会话已经不认这个 requestId 时空操作）。
            "modPromptSuggestResult" -> {
                val requestId = (msg["requestId"] as? JsonPrimitive)?.contentOrNull ?: return
                val isShown = (msg["isShown"] as? JsonPrimitive)?.booleanOrNull == true
                try {
                    session.agent?.resolveModPromptSuggest(requestId, isShown)
                } catch (e: StdioClientException) {
                    LOG.warn("resolveModPromptSuggest failed: ${e.message}")
                }
            }

            else -> LOG.debug("Unhandled webview command: $command")
        }
    }

    private suspend fun handleListRewindCheckpoints() {
        val checkpoints = try {
            session.agent?.listRewindCheckpoints()?.jsonObject?.get("checkpoints") ?: JsonArray(emptyList())
        } catch (e: StdioClientException) {
            LOG.warn("listRewindCheckpoints failed: ${e.message}")
            JsonArray(emptyList())
        }
        postMessage("rewindCheckpoints", buildJsonObject { put("checkpoints", checkpoints) })
    }

    private suspend fun handleGetConfiguredModels() {
        val result = try {
            session.agent?.getConfiguredModels()?.jsonObject
        } catch (e: StdioClientException) {
            LOG.warn("getConfiguredModels failed: ${e.message}")
            null
        }
        val models = result?.get("models") ?: JsonArray(emptyList())
        val currentModel = result?.get("currentModel") ?: JsonNull
        postMessage("configuredModels", buildJsonObject {
            put("models", models)
            put("currentModel", currentModel)
        })
    }

    private suspend fun handleSetModel(model: String) {
        try {
            session.agent?.setModel(model)
        } catch (e: StdioClientException) {
            LOG.warn("setModel failed: ${e.message}")
        }
    }

    // ── /btw side question: answer out-of-band, echo the question (and the
    // requestId) so the webview can match the reply against the in-flight turn
    // and drop stale ones (spec commands/btw-command.md「Webview 端继续提问」）──
    private suspend fun handleAskBtw(
        question: String,
        history: JsonElement?,
        requestId: String?,
        segmentId: String?,
    ) {
        try {
            val answer = session.agent?.askBtw(question, history, requestId, segmentId)
                ?: throw StdioClientException("智能体未初始化")
            postMessage("btwResponse", buildJsonObject {
                put("question", question)
                requestId?.let { put("requestId", it) }
                put("answer", answer)
            })
        } catch (e: StdioClientException) {
            LOG.warn("askBtw failed: ${e.message}", e)
            postMessage("btwError", buildJsonObject {
                put("question", question)
                requestId?.let { put("requestId", it) }
                put("error", e.message ?: "unknown")
            })
        }
    }

    /** 关闭一段侧聊：让引擎释放冻结前缀并中止在途的那一轮（spec 场景 6）。 */
    private suspend fun handleCloseBtw(segmentId: String) {
        try {
            session.agent?.closeBtw(segmentId)
        } catch (e: StdioClientException) {
            // 宿主侧的旧版 CLI 没接这个方法：那一轮会在引擎侧跑完，回包被页面丢弃。
            LOG.warn("closeBtw failed: ${e.message}")
        }
    }

    // ── Rewind: webview already confirmed → rewind → re-pull → rewindResult + setInitialState + focusInput + scrollToBottom ──
    //
    // 边界在 CLI 那边：宿主没有数组可截断，也不去定位锚点（spec
    // ui/message-rendering-system.md「宿主不保留消息内容，用的时候现取」场景 6）。
    // 回滚完成后无条件重拉整份，回包原样放进随后那次快照推给界面 —— 界面显示的条数
    // 因此与 SDK 一致。rewindResult 只是回执（webview 会据此先切自己那份，随后的
    // 快照以重拉结果为准）；没带 requestId 的旧 webview / 远程页少了这条回执，列表
    // 照样推。
    private suspend fun handleRewindToMessage(messageId: String, requestId: String?) {
        try {
            val inputContent = session.agent?.rewindToMessage(messageId) ?: ""
            session.inputContent = inputContent
            if (requestId != null) {
                postMessage("rewindResult", buildJsonObject {
                    put("requestId", requestId)
                    put("messageId", messageId)
                    put("ok", true)
                })
            }
            // 重拉由 handleWebviewReady 自己做一次（首屏那一页就是回滚后的新边界），
            // 这里不预先取一遍。
            handleWebviewReady()
            postMessage("focusInput", JsonObject(emptyMap()))
            postMessage("scrollToBottom", JsonObject(emptyMap()))
        } catch (e: StdioClientException) {
            LOG.warn("rewindToMessage failed: ${e.message}", e)
            if (requestId != null) {
                postMessage("rewindResult", buildJsonObject {
                    put("requestId", requestId)
                    put("messageId", messageId)
                    put("ok", false)
                    put("error", e.message ?: "unknown")
                })
            }
            IdeService.showError(project, "回滚失败: ${e.message}")
        }
    }

    // ── Fork: 派生一段新对话 ───────────────────────────────────────────
    //
    // 切点由界面给（用户点的那条消息），引擎负责把它挪到那一轮末尾再复制转录，
    // 所以宿主不定位锚点、也不截断（spec ui/message-actions.md 故事 3）。没有切点
    // 就是输入框里的 `/branch`：从末尾整段复制（spec
    // commands/branch-command.md「在界面里也能整段另开一条」）。
    // 换会话后与 rewind 一样由 handleWebviewReady 现取首屏那一页；草稿清空是
    // `session.inputContent = ""` —— 界面首屏拿到的就是这个字段。插件端不开第二个
    // 面板：这个工具窗口原地换绑到新会话（拍板口径，见同一故事场景 5）。
    private suspend fun handleForkSession(messageId: String?, requestId: String?) {
        var failure: String? = null
        val created = try {
            session.agent?.branchSession(messageId)
        } catch (e: StdioClientException) {
            LOG.warn("forkSession failed: ${e.message}", e)
            failure = e.message ?: "unknown"
            null
        }
        if (created == null) {
            // null 有两种来路：引擎不受理（没有消息），或上面那次异常。「正在
            // 回复」不再是一种：`branchSession` 带的是 `interrupt` 档，那一轮会先
            // 被中断（spec ui/message-actions.md 故事 3 场景 8）。
            val reason = failure ?: "当前对话还没有可复制的消息"
            if (requestId != null) {
                postMessage("forkResult", buildJsonObject {
                    put("requestId", requestId)
                    if (messageId != null) put("messageId", messageId)
                    put("ok", false)
                    put("error", reason)
                })
            }
            IdeService.showError(project, "Fork 失败: $reason")
            return
        }
        session.inputContent = ""
        if (requestId != null) {
            postMessage("forkResult", buildJsonObject {
                put("requestId", requestId)
                if (messageId != null) put("messageId", messageId)
                put("ok", true)
                // 界面用它在提示里点名「已复制为「X」」；`branchSession` 回的
                // 第二项就是新会话的派生标题。
                put("title", created.second)
            })
        }
        // 新会话的首屏由它自己现取（此刻 sessionId 已经被 sessionIdChange 换掉）。
        handleWebviewReady()
        postMessage("focusInput", JsonObject(emptyMap()))
        postMessage("scrollToBottom", JsonObject(emptyMap()))
    }

    /**
     * Plugin install/enable/disable/uninstall/update share the same shape (VSCE :101-328):
     * run the mutation, reload the list, then report the result. Install/uninstall/
     * update/scope-change additionally report the outcome per the spec's verbatim
     * wording (spec plugin「插件市场操作提示」). Plugin changes are NOT applied to the
     * live agents here — they take effect on the next /reload-plugins (spec
     *「插件变更的就地重载」).
     */
    private suspend fun handlePluginMutation(
        command: String,
        msg: JsonObject,
        action: suspend (pluginId: String, scope: String?) -> JsonElement?,
    ) {
        val pluginId = msg["pluginId"]?.jsonPrimitive?.content ?: return
        val scope = msg["scope"]?.jsonPrimitive?.content
        try {
            val result = action(pluginId, scope)
            postListPlugins()
            pluginMutationSuccessMessage(command, pluginId, scope, result)?.let {
                IdeService.showInfo(project, it)
            }
            IdeService.showInfo(project, PLUGIN_CHANGE_PENDING_MESSAGE)
        } catch (e: StdioClientException) {
            LOG.warn("plugin mutation failed: ${e.message}")
            IdeService.showError(project, "插件操作失败: ${e.message}")
        }
    }

    /**
     * 插件变更成功后的结果提示（spec plugin「插件市场操作提示」）：文案与原型/需求
     * 文档逐字一致。显示名优先取回包里的 name（install/update 返回 InstalledPlugin），
     * 否则从 `<name>@<marketplace>` 形式的 pluginId 取名称段；启用/禁用不在文档口径
     * 内，返回 null 即不提示。
     */
    private fun pluginMutationSuccessMessage(
        command: String,
        pluginId: String,
        scope: String?,
        result: JsonElement?,
    ): String? {
        val resultObj = result as? JsonObject
        val name = resultObj?.get("name")?.jsonPrimitive?.contentOrNull
            ?: pluginId.substringBefore("@")
        val targetScope = scope ?: "user"
        return when (command) {
            "installPlugin" -> "已安装「$name」（作用域：$targetScope）"
            "uninstallPlugin" -> "已卸载「$name」"
            "updatePlugin" -> {
                val version = resultObj?.get("version")?.jsonPrimitive?.contentOrNull
                if (version != null) "已更新「$name」至 v$version" else "已更新「$name」"
            }
            "setPluginScope" -> "已更新「$name」的作用域：$targetScope"
            else -> null
        }
    }

    /**
     * 插件市场「新建市场 → 本地路径」的原生目录选择器。FileChooser 只能在 EDT 上调，
     * 这里把选择动作 marshal 到 EDT 并等用户选完（本协程在后台线程，阻塞安全）；
     * 用户取消返回 null。
     */
    private fun choosePluginMarketFolder(): String? {
        var chosen: String? = null
        val action = Runnable {
            chosen = FileChooser.chooseFile(
                FileChooserDescriptorFactory.createSingleFolderDescriptor()
                    .withTitle("选择插件市场目录"),
                project,
                null,
            )?.path
        }
        if (SwingUtilities.isEventDispatchThread()) {
            action.run()
        } else {
            ApplicationManager.getApplication().invokeAndWait(action)
        }
        return chosen
    }

    private suspend fun postListPlugins(refreshed: Boolean = false) {
        val plugins = try {
            session.agent?.listPlugins(currentWorkdir())?.jsonObject?.get("plugins") ?: JsonArray(emptyList())
        } catch (e: StdioClientException) {
            LOG.warn("listPlugins failed: ${e.message}")
            JsonArray(emptyList())
        }
        postMessage("listPluginsResponse", buildJsonObject {
            put("plugins", plugins)
            if (refreshed) put("refreshed", true)
            // anchorWorkdir = 锚点工程（spec ecosystem/plugin A-018），见上方 listPlugins 分支
            put("anchorWorkdir", currentWorkdir())
        })
    }

    private suspend fun postListMarketplaces(refreshed: Boolean = false) {
        val marketplaces = try {
            session.agent?.listMarketplaces(currentWorkdir()) ?: JsonObject(emptyMap())
        } catch (e: StdioClientException) {
            LOG.warn("listMarketplaces failed: ${e.message}")
            JsonObject(emptyMap())
        }
        postMessage("listMarketplacesResponse", buildJsonObject {
            put("marketplaces", marketplaces)
            if (refreshed) put("refreshed", true)
        })
    }

    /**
     * Mirrors VSCE updateAllSessionsConfig(): rebuild every live agent so auth changes
     * (login/logout) take effect. Plugin changes no longer go through this path — they
     * wait for /reload-plugins (spec「插件变更的就地重载」). No session-level overrides
     * are sent — 模型经 `setModel` RPC、用户偏好经用户级 settings.json 实时重载（spec
     *「分层职责」）。
     */
    private suspend fun reloadAgentConfig() {
        WaveBackendService.getInstance(project).updateAllSessionsConfig()
    }

    private fun currentWorkdir(): String =
        session.agent?.sessionCwd ?: session.agent?.currentWorkdir ?: project.basePath ?: System.getProperty("user.dir")

    // ── 三档记忆文件（设置页 AGENTS.md 编辑器）──────────────────────────
    //
    // 有 live agent 就经它（`StdioAgent` 把会话 id 放进请求信封，CLI 走 agent 的
    // 记忆服务——保存时由 MemoryService 清缓存，当前会话下一轮注入的就是新内容）；
    // 没有就经共享 CLI 进程，CLI 侧在没有 session 时**直读直写文件**，与桌面端 /
    // VSCE 的兜底同形（spec 场景 5：「无会话时直读直写文件」不是降级，是要求）。
    // 失败一律抛出，由调用方给出可区分的失败提示。

    private suspend fun readAgentsContent(scope: String, workdir: String?): JsonObject {
        val wd = resolveMemoryWorkdir(scope, workdir)
        val agent = session.agent
        val reply = if (agent != null) {
            agent.getAgentsContent(scope, wd)
        } else {
            StdioAgent.readAgentsContent(utilityClient(), scope, wd)
        }
        // 整份回包往下带（content + 读状态），由调用方原样透传给 webview。
        return reply as? JsonObject ?: JsonObject(emptyMap())
    }

    private suspend fun writeAgentsContent(
        scope: String,
        content: String,
        workdir: String?,
        expectedHash: JsonElement?,
    ): JsonObject {
        val wd = resolveMemoryWorkdir(scope, workdir)
        val agent = session.agent
        val reply = if (agent != null) {
            agent.setAgentsContent(scope, content, wd, expectedHash)
        } else {
            StdioAgent.writeAgentsContent(utilityClient(), scope, content, wd, expectedHash)
        }
        // ok / conflict / error 全由 CLI 判定，宿主只搬。
        return reply as? JsonObject ?: JsonObject(emptyMap())
    }

    /**
     * 用户级不需要 workdir；项目级 / 个人级必需 —— CLI 缺省会以 INVALID_PARAMS 拒绝。
     * webview 平时会带（settingsState 的 workdir），这里只兜「没带」的情况，口径与
     * 其它项目级 RPC 一致：会话起点 → 工程根目录。
     */
    private fun resolveMemoryWorkdir(scope: String, workdir: String?): String? =
        if (scope == "user") null else workdir ?: currentWorkdir()

    /**
     * 把 CLI 回包里的可选字段原样抄进宿主回包：字段在就照抄（`JsonNull` 也照抄
     * ——「值为 null」与「字段缺失」语义不同，例如 `hash: null` 表示文件不存在，
     * 缺这个字段表示没有这份状态），字段缺失就不放这个 key。
     */
    private fun JsonObject.copyPresentFields(
        target: JsonObjectBuilder,
        vararg keys: String,
    ) {
        for (key in keys) {
            val value = this[key] ?: continue
            target.put(key, value)
        }
    }

    /** 失败原因首行并截断：RPC 错误常带整段堆栈，提示气泡里读不完（口径同登录失败）。 */
    private fun failureReason(e: Exception): String {
        val reason = e.message?.lineSequence()?.firstOrNull()?.trim()
            ?.takeIf { it.isNotEmpty() } ?: "未知错误"
        return if (reason.length > 200) reason.take(200) + "…" else reason
    }

    private fun pluginVersion(): String {
        // Read the <version> tag from our own META-INF/plugin.xml: the IntelliJ
        // Platform Gradle Plugin injects the build version there at package time,
        // so this avoids the platform's plugin-descriptor APIs (which became
        // @ApiStatus.Internal in 2026.2).
        val url = javaClass.classLoader.getResource("META-INF/plugin.xml") ?: return ""
        return try {
            url.openStream().use { stream ->
                stream.bufferedReader().useLines { lines ->
                    lines.firstOrNull { it.trimStart().startsWith("<version>") }
                        ?.substringAfter("<version>")?.substringBefore("</version>")?.trim() ?: ""
                }
            }
        } catch (e: Exception) {
            LOG.warn("Failed to read plugin version: ${e.message}")
            ""
        }
    }

    /** Decode webview file payload → bytes. data may be a base64/data-url string (best effort). */
    private fun decodeFileData(data: JsonElement?): ByteArray {
        if (data == null) return ByteArray(0)
        val s = (data as? JsonPrimitive)?.content ?: return ByteArray(0)
        val b64 = s.substringAfter(",", s).takeIf { s.contains(",") } ?: s
        return try {
            if (b64.isEmpty()) ByteArray(0) else Base64.getDecoder().decode(b64)
        } catch (e: Exception) {
            b64.toByteArray(Charsets.UTF_8)
        }
    }

    /**
     * 设置页配置回包。[echoToChat] 时把**同一条**也推给聊天 webview：设置页是独立的
     * editor tab，宿主回包到不了聊天那块面板，而聚焦视图的持久默认 viewMode 读的正是
     * configurationData —— 不推就得等下一次快照才换档（spec ui/focus-view.md 场景 1
     * 「改完已打开的聊天视图立刻跟着折叠，不需要刷新」）。跨面通道与 prefillPrompt 同
     * 一条（WavePanelHolder 里那块聊天面板；没有聊天时是 no-op）。
     */
    private suspend fun postConfigurationResponse(echoToChat: Boolean = false) {
        val payload = buildJsonObject {
            put("configurationData", configurationDataJson())
        }
        postMessage("configurationResponse", payload)
        if (echoToChat) {
            WavePanelHolder.getInstance(project).panel?.postMessage(
                "configurationResponse",
                payload,
            )
        }
    }

    /**
     * 设置页配置回包载荷：**只有用户偏好**（读用户级 `~/.wave/settings.json`，经
     * 共享 CLI 进程）。
     * 用户偏好的**初始值读取以该文件为落点**，不得回读宿主私有存储
     * （spec agent-config「插件端配置入口」场景 6）；回包里的值是该偏好的
     * **生效值**（可能来自 Remote 组织下发 / 机器环境变量），`preferenceSources`
     * 标明每个键的来源层，设置页据此把被组织配置覆盖的键显示为「生效值 + 置灰」。
     * 读取失败降级为空。
     *
     * **对话模型**选择不在回包里（经底栏模型选择器走宿主 RPC）；补全模型
     * （顶层 `completionModel`）是配置文件里的用户偏好键，故在回包里（见
     * spec ui/code-completion.md 故事 4）。服务端地址不是用户偏好键：设置页
     * 不提供该入口（唯一入口是 `env.WAVE_SERVER_URL`），宿主的
     * `authStatusResponse.serverUrl` 单独下发（由 CLI 的 getAuthStatus 解析）。
     */
    private suspend fun configurationDataJson(): JsonObject {
        val prefs = try {
            readUserSettings()
        } catch (e: Exception) {
            LOG.warn("getUserSettings failed: ${e.message}")
            JsonObject(emptyMap())
        }
        return buildJsonObject {
            prefs["language"]?.let { put("language", it) }
            prefs["contextLength"]?.let { put("contextLength", it) }
            prefs["autoMemoryEnabled"]?.let { put("autoMemoryEnabled", it) }
            prefs["autoMemoryFrequency"]?.let { put("autoMemoryFrequency", it) }
            // 补全模型 / 开关（顶层 completionModel / completionEnabled，spec
            // ui/code-completion.md 故事 4–5）：与对话模型不同，它们是配置文件里的
            // 用户偏好键，故随本回包走。
            prefs["completionModel"]?.let { put("completionModel", it) }
            prefs["completionEnabled"]?.let { put("completionEnabled", it) }
            // 下一步编辑建议开关（顶层 nextEditEnabled，缺省为关，spec
            // ui/next-edit-suggestion.md 故事 6）。
            prefs["nextEditEnabled"]?.let { put("nextEditEnabled", it) }
            // 企业知识库开关（顶层 enableKnowledgeBase，缺省为关，spec
            // core/agent-config.md「企业知识库开关」）。
            prefs["enableKnowledgeBase"]?.let { put("enableKnowledgeBase", it) }
            // 核心工具收进 REPL（Code Mode）（顶层 enableReplCoreTools，缺省为开，spec
            // core/repl-tool.md 边界说明「设置页只露二级开关」）。
            prefs["enableReplCoreTools"]?.let { put("enableReplCoreTools", it) }
            // 视图档位（顶层 viewMode，缺省为 focus，spec ui/focus-view.md 场景 1）。
            prefs["viewMode"]?.let { put("viewMode", it) }
            prefs["preferenceSources"]?.let { put("preferenceSources", it) }
        }
    }

    /**
     * 读用户级偏好（settings.json）——`getUserSettings` 是全局（无 session）请求，
     * 经共享 CLI 进程，无需 live agent（设置标签页在无聊天会话时也能拿到真值）。
     */
    private suspend fun readUserSettings(): JsonObject {
        val (client, _) = WaveBackendService.getInstance(project).ensureClient()
        return StdioAgent.getUserSettings(client)
    }

    /**
     * 写用户级偏好（settings.json）——只取用户偏好键，扩展本地键不落该文件
     * （spec agent-config 边界说明「用户偏好的落点」）。补全模型/开关是配置文件
     * 里的用户偏好键，故在白名单内；**对话模型**不在（那是模型选择器写顶层
     * `model` 的路径）。
     */
    private suspend fun writeUserSettings(data: JsonObject) {
        val patch = buildJsonObject {
            data["language"]?.let { put("language", it) }
            data["contextLength"]?.let { put("contextLength", it) }
            data["autoMemoryEnabled"]?.let { put("autoMemoryEnabled", it) }
            data["autoMemoryFrequency"]?.let { put("autoMemoryFrequency", it) }
            // 补全模型：空串视作未提供（省略键 = 不改该键）；否则「清空下拉」会被
            // 翻译成写一个空模型名（与回读侧同一判据）。
            data["completionModel"]
                ?.jsonPrimitive?.contentOrNull
                ?.trim()
                ?.takeIf { it.isNotEmpty() }
                ?.let { put("completionModel", it) }
            data["completionEnabled"]?.let { put("completionEnabled", it) }
            data["nextEditEnabled"]?.let { put("nextEditEnabled", it) }
            data["enableKnowledgeBase"]?.let { put("enableKnowledgeBase", it) }
            data["enableReplCoreTools"]?.let { put("enableReplCoreTools", it) }
            // 视图档位（顶层 viewMode）：设置页那颗开关写 focus / verbose。
            data["viewMode"]?.let { put("viewMode", it) }
        }
        val (client, _) = WaveBackendService.getInstance(project).ensureClient()
        StdioAgent.updateUserSettings(client, patch)
    }

    /**
     * 上翻一页更早的历史（webview → host，spec ui/message-rendering-system.md「首屏
     * 一页，上翻按需取更早」）。
     *
     * `before` 是排他上锚点 = 界面当前的第一条；SDK 从转录按游标往回读，压缩之前的
     * 历史也读得到，宿主一个字段都不留。回包原样带着 `hasMore`；`anchorLost` 说明锚点
     * 在转录里已经不在了（/rewind 之类），这时回空页 + `hasMore = false`，由界面换一个
     * 更早的已知 id 重试 —— 不能在这里替它猜。
     *
     * 取不到（RPC 失败）也回一页空的：界面收到带 requestId 的回包才会清掉「正在加载」，
     * 不回就等于把它卡在加载态。
     */
    /**
     * 整条会话的用户消息索引（spec ui/transcript-outline.md 场景 16）。取不到就回
     * 空列表：界面按「只画已加载的消息」降级（场景 20），不报错、不隐藏刻度。
     */
    private suspend fun handleGetTranscriptOutline(requestId: String) {
        val items = session.fetchTranscriptOutline() ?: JsonArray(emptyList())
        postMessage("transcriptOutline", buildJsonObject {
            put("requestId", requestId)
            put("items", items)
        })
    }

    /**
     * 从锚点往后的一页（同一份 spec 场景 17）：整表替换当前窗口。`hasLater` 表示
     * 这一页的末尾之后还有内容（此时底部的入口该变成「回到最新一页」）。
     * 不带 `from` = 尾页（「回到最新一页」，场景 18）。
     */
    private suspend fun handleLoadMessagePage(from: String?, requestId: String) {
        val page = if (from == null) session.fetchInitialPage() else session.fetchPageFrom(from)
        val messages = page?.get("messages") as? JsonArray
        val hasMore = (page?.get("hasMore") as? JsonPrimitive)?.booleanOrNull ?: false
        val hasLater = (page?.get("hasLater") as? JsonPrimitive)?.booleanOrNull ?: false
        val anchorLost = (page?.get("anchorLost") as? JsonPrimitive)?.booleanOrNull ?: false
        val truncated = (page?.get("truncated") as? JsonPrimitive)?.booleanOrNull ?: false
        postMessage("messagePage", buildJsonObject {
            put("requestId", requestId)
            if (from != null) put("from", from)
            put("messages", messages ?: JsonArray(emptyList()))
            put("hasMore", hasMore)
            put("hasLater", hasLater)
            put("anchorLost", anchorLost)
            put("truncated", truncated)
        })
    }

    private suspend fun handleLoadEarlierMessages(before: String, requestId: String, limit: Int?) {
        val page = session.fetchEarlierPage(before, limit)
        val messages = page?.get("messages") as? JsonArray
        val hasMore = (page?.get("hasMore") as? JsonPrimitive)?.booleanOrNull ?: false
        val anchorLost = (page?.get("anchorLost") as? JsonPrimitive)?.booleanOrNull ?: false
        val truncated = (page?.get("truncated") as? JsonPrimitive)?.booleanOrNull ?: false
        postMessage("earlierMessages", buildJsonObject {
            put("requestId", requestId)
            put("messages", messages ?: JsonArray(emptyList()))
            put("hasMore", hasMore)
            put("anchorLost", anchorLost)
            put("truncated", truncated)
        })
    }

    /**
     * 首屏 / 切会话 / 恢复 / 回滚之后那次快照。
     *
     * 列表只是这次快照的载荷：宿主不写字段、不留引用（spec
     * ui/message-rendering-system.md「宿主不保留消息内容，用的时候现取」场景 1）。
     * 只取首屏那一页，更早的由用户上翻时按游标再来要。
     */
    private suspend fun handleWebviewReady() {
        if (session.agent == null) {
            WaveBackendService.getInstance(project).initializeSession(session, null)
        }
        // Pull the real session list now that the agent is up. VSCE relies on
        // sessionIdChange to trigger listSessions, but a freshly-created session
        // may not emit that notification, so refresh explicitly here.
        session.refreshSessions()
        // 首屏只取一页（spec ui/message-rendering-system.md「首屏一页，上翻按需取
        // 更早」）：服务端不推快照，宿主现取一次，回包直接进 setInitialState。取不到
        // 时回落到调用方已经拿到的 `pulledMessages`（/rewind 的重拉结果）；
        // 两边都没有就把列表留空并置 keepMessages，界面保留手里那份。
        val initialPage = session.fetchInitialPage()
        val messages = initialPage?.get("messages") as? JsonArray
        val hasEarlier = (initialPage?.get("hasMore") as? JsonPrimitive)?.booleanOrNull ?: false
        val truncated = (initialPage?.get("truncated") as? JsonPrimitive)?.booleanOrNull ?: false
        // Refresh serverUrl + isAuthenticated from auth status before sending initial state.
        // Mirrors VSCE messageHandler.ts:622-633: without isAuthenticated the webview's
        // WelcomeView wrongly shows the login CTA to already-logged-in users (it never
        // re-requests auth status on its own), and MoreMenu hides "退出登录".
        // serverUrl 随 authStatusResponse 下发（配置回包不再携带它）：webview 的
        // 「企业控制台 / 帮助文档」按钮读它。
        var isAuthenticated = false
        // 凭据形态：与 isAuthenticated 同一次查询、原样透传（缺失即旧宿主，webview 回落旧判据）。
        var credential: JsonElement? = null
        try {
            val auth = session.agent?.getAuthStatus()?.jsonObject
            val url = (auth?.get("serverUrl") as? JsonPrimitive)?.contentOrNull ?: ""
            isAuthenticated = (auth?.get("isAuthenticated") as? JsonPrimitive)?.contentOrNull?.toBoolean() ?: false
            credential = auth?.get("credential")
            postMessage("authStatusResponse", buildJsonObject {
                put("isAuthenticated", isAuthenticated)
                credential?.let { put("credential", it) }
                put("user", auth?.get("user") ?: JsonNull)
                put("serverUrl", url)
            })
        } catch (e: StdioClientException) {
            LOG.warn("getAuthStatus on webviewReady failed: ${e.message}")
        }
        postMessage("setInitialState", buildJsonObject {
            // 列表就是上面那次现取的首屏。取不到时不拿空列表冒充「这条会话没了」：
            // keepMessages 让界面保留手里那份。
            put("messages", messages ?: JsonArray(emptyList()))
            put("hasEarlier", hasEarlier)
            put("truncated", truncated)
            if (messages == null) put("keepMessages", true)
            put("tasks", session.tasks ?: JsonArray(emptyList()))
            put("backgroundTasks", session.backgroundTasks ?: JsonArray(emptyList()))
            put("workflowRuns", session.workflowRuns ?: JsonArray(emptyList()))
            put("inputContent", session.inputContent)
            put("isStreaming", session.isStreaming)
            put("isCommandRunning", session.isCommandRunning)
            put("sessions", JsonArray(emptyList()))
            // Mirrors VSCE chatProvider.ts:650-656: push currentSession so the webview can
            // derive the header title (getSessionTitle guards on currentSession !== undefined)
            // and track the active session from the very first render. Without this the title
            // stays stuck on "新对话" even after the user sends a message.
            val sid = session.sessionId
            val agent = session.agent
            if (sid != null && agent != null) {
                put("session", buildJsonObject {
                    put("id", sid)
                    put("sessionType", "main")
                    put("workdir", agent.currentWorkdir ?: "")
                    put("lastActiveAt", java.time.Instant.now().toString())
                    put("latestTotalTokens", agent.latestTotalTokens ?: 0)
                })
            }
            put("isAuthenticated", isAuthenticated)
            credential?.let { put("credential", it) }
            put("workdir", currentWorkdir())
            put("configurationData", configurationDataJson())
            put("permissionMode", session.permissionMode ?: "default")
            put("queuedMessages", session.messageQueue ?: JsonArray(emptyList()))
            // pending confirmations
            val confirmations = session.pendingConfirmations.values.map { pc ->
                buildJsonObject {
                    put("confirmationId", pc.confirmationId)
                    put("toolName", pc.toolName)
                    put("confirmationType", pc.confirmationType)
                    if (pc.toolInput != null) put("toolInput", pc.toolInput)
                    if (pc.planContent != null) put("planContent", pc.planContent)
                    if (pc.permissionMode != null) put("permissionMode", pc.permissionMode)
                    if (pc.outsideSafeZoneDirectory != null) put("outsideSafeZoneDirectory", pc.outsideSafeZoneDirectory)
                    if (pc.oldContent != null) put("oldContent", pc.oldContent)
                }
            }
            put("pendingConfirmations", JsonArray(confirmations))
        })
        // Replay the session's context-usage percentage (mirrors VSCE
        // handleWebviewReady): a webview re-created long after the last token
        // change receives no contextUsage notification — and it clears the ring
        // on every session switch — leaving it empty until the next turn. It is
        // an agent-side *state* refreshed by the pull above (`getMessages` 回包
        // 里的 contextUsagePercent，不是消息内容), so it survives the pull whose
        // list we just dropped; must follow setInitialState so it is attributed to
        // the incoming session.
        session.agent?.contextUsagePercent?.let { percent ->
            postMessage("contextUsage", buildJsonObject { put("percent", percent) })
        }
        // 插件 mod 面板（spec ecosystem/plugin-mods.md「生命周期」）：webview 重建
        // 之后靠这份元信息把 mod tab 补回来，否则用户要等 mod 下一次
        // `$.ui.invalidate` 才能再看到面板。回放的都是 `stale` 帧（新 surface 手里
        // 没有树），由 webview 自己来要。
        try {
            val panels = session.agent?.getModPanels()?.jsonArray ?: JsonArray(emptyList())
            for (panel in panels) {
                postMessage("desktopModPanelUpdate", buildJsonObject { put("payload", panel) })
            }
        } catch (e: StdioClientException) {
            LOG.warn("getModPanels on webviewReady failed: ${e.message}")
        }
    }

    private suspend fun handleSlashCommands(filterText: String) {
        val agent = session.agent
        // 宿主本地命令不在这里维护：服务端有一张按入口过滤的表，`jetbrains` 就是
        // 本入口的标识（spec ui/slash-commands.md「弹窗里的宿主命令只有一份表」）。
        // Kotlin 侧因此不再有 localCommand 名单——它读的是同一份 JSON。
        val all: List<JsonObject> = try {
            val res = agent?.getSlashCommands("jetbrains")?.jsonObject
            res?.get("commands")?.jsonArray?.map { it.jsonObject } ?: emptyList()
        } catch (e: StdioClientException) {
            LOG.warn("getSlashCommands failed: ${e.message}")
            emptyList()
        }
        // VSCE messageHandler.ts:618-624: filter by id/name (case-insensitive includes)
        val filtered = if (filterText.trim().isNotEmpty()) {
            val f = filterText.lowercase()
            all.filter { cmd ->
                val id = cmd["id"]?.jsonPrimitive?.content?.lowercase() ?: ""
                val name = cmd["name"]?.jsonPrimitive?.content?.lowercase() ?: ""
                id.contains(f) || name.contains(f)
            }
        } else {
            all
        }
        postMessage("slashCommandsResponse", buildJsonObject {
            put("commands", JsonArray(filtered))
        })
    }

    /**
     * /plan command (spec plan-mode.md): delegate to [PlanCommand.decide] and
     * execute the decided action — switch to plan mode (optionally starting a
     * plan query), or fetch the current plan file via the stdio getPlanFile RPC
     * and open it in the editor-area plan tab.
     */
    private suspend fun handlePlanCommand(args: String?) {
        val agent = session.agent ?: return
        try {
            when (val decision = PlanCommand.decide(args, agent.permissionMode)) {
                is PlanCommand.Decision.Switch -> {
                    agent.setPermissionMode("plan")
                    // Bare /plan outside plan mode: mode switched; the plan tab opens
                    // on its own once ExitPlanMode delivers content via PermissionFlow.
                }
                is PlanCommand.Decision.Query -> {
                    agent.setPermissionMode("plan")
                    agent.sendMessage(decision.description)
                }
                PlanCommand.Decision.Show -> {
                    // Already in plan mode — display the current plan file contents.
                    val planFile = agent.getPlanFile()
                    val content = planFile?.jsonObject?.get("content")?.jsonPrimitive?.contentOrNull
                    if (!content.isNullOrEmpty()) {
                        WavePanelHolder.getInstance(project)
                            .showPlanPreview(session, PlanPreviewBuilder.buildHtml(content))
                    }
                }
            }
        } catch (e: StdioClientException) {
            LOG.warn("/plan failed: ${e.message}", e)
        }
    }
}
