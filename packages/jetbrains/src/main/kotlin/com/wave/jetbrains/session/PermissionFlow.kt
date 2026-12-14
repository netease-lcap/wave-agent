package com.wave.jetbrains.session

import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.project.Project
import com.wave.jetbrains.WavePanelHolder
import com.wave.jetbrains.stdio.StdioClientException
import com.wave.jetbrains.util.Edt
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/**
 * Permission request flow: server permissionRequest → showConfirmation (webview)
 * → confirmationResponse (user) → sendPermissionResponse (stdio).
 * Mirrors packages/vscode/src/chatProvider.ts:394-434 + messageHandler confirmationResponse.
 */
object PermissionFlow {
    private val LOG = logger<PermissionFlow>()
    private var counter = 0

    private const val EXIT_PLAN_MODE = "ExitPlanMode"

    suspend fun handle(project: Project, session: WaveSession, requestId: String, context: JsonElement?) {
        val ctx = context?.jsonObject
        val toolName = ctx?.get("toolName")?.jsonPrimitive?.content ?: ""
        val confirmationType = confirmationTypeFor(toolName)
        val toolInput = ctx?.get("toolInput")
        val planContent = ctx?.get("planContent")?.jsonPrimitive?.content
        val suggestedPrefix = ctx?.get("suggestedPrefix")?.jsonPrimitive?.content
        val hidePersistentOption = ctx?.get("hidePersistentOption")?.jsonPrimitive?.content?.toBoolean() ?: false
        val permissionMode = ctx?.get("permissionMode")?.jsonPrimitive?.content
        val outsideSafeZoneDirectory = ctx?.get("outsideSafeZoneDirectory")?.jsonPrimitive?.content
        val oldContent = ctx?.get("oldContent")?.jsonPrimitive?.content

        // JB: ExitPlanMode plan preview lives in the editor-area tab (right column of the chat
        // split pane), not inside the confirmation dialog. Render it before showing the compact
        // dialog and strip planContent from the webview message so the dialog shrinks to just
        // the confirmation options. VS Code/desktop keep the in-dialog preview (they still send
        // planContent through showConfirmation). See docs/specs/core/plan-mode.md.
        val isPlanApproval = isPlanApproval(toolName)
        val preview = planPreviewFor(isPlanApproval, planContent)
        if (preview != null) {
            WavePanelHolder.getInstance(project).showPlanPreview(session, preview)
        }

        val confirmationId = "confirmation_${System.currentTimeMillis()}_${counter++}"
        val deferred = CompletableDeferred<JsonObject?>()
        session.pendingConfirmations[confirmationId] = PendingConfirmation(
            confirmationId = confirmationId,
            requestId = requestId,
            deferred = deferred,
            toolName = toolName,
            confirmationType = confirmationType,
            toolInput = toolInput,
            planContent = if (isPlanApproval) null else planContent,
            permissionMode = permissionMode,
            outsideSafeZoneDirectory = outsideSafeZoneDirectory,
            oldContent = oldContent,
        )

        Edt.invokeLater {
            session.postMessage(
                "showConfirmation",
                buildConfirmationPayload(
                    confirmationId = confirmationId,
                    toolName = toolName,
                    confirmationType = confirmationType,
                    toolInput = toolInput,
                    planContent = planContent,
                    suggestedPrefix = suggestedPrefix,
                    hidePersistentOption = hidePersistentOption,
                    permissionMode = permissionMode,
                    outsideSafeZoneDirectory = outsideSafeZoneDirectory,
                    oldContent = oldContent,
                ),
            )
        }

        try {
            // null = 这条请求已经被**别处**答完了（`resolveElsewhere`）：答复已经由
            // 答话方发过，这里再发一次只会是一条 requestId 已消失的帧。
            val decision = deferred.await() ?: return
            session.agent?.sendPermissionResponse(requestId, decision)
        } catch (e: Exception) {
            LOG.warn("Permission confirmation failed: ${e.message}")
        }
    }

    /**
     * 这条请求已经被**别处**答完了（`permissionResolved`，源头是持有会话的那个
     * `wave --stdio` 进程）：把本端那张卡撤掉，不再回包。
     *
     * 插件端同样能开远程控制，所以手机上的审批会落到同一个子进程；请求只有一份、
     * 卡却每个客户端各挂一份，不在收卡，用户回到 IDE 就压着几张已经答过的卡。
     * 收尾与 [resolveConfirmation] 一致，只差没有答复要发：删掉待确认记录、把
     * deferred 用 null 了结、让 webview 撤卡。
     */
    suspend fun resolveElsewhere(session: WaveSession, requestId: String) {
        if (requestId.isEmpty()) return
        dropPending(
            session,
            session.pendingConfirmations
                .filterValues { it.requestId == requestId }
                .keys.toList(),
        )
    }

    /**
     * 中断本轮：挂在它身上的待确认也一起作废（spec ui/confirm-ui.md 边界「中断本轮
     * 之后那张卡会残留吗」）。卡片现在是消息流里的一行，不撤就是一张「本轮已经结束、
     * 卡还在等」的僵尸卡。收尾与 [resolveElsewhere] 一致，只差没有答复要发。
     */
    suspend fun dropAllPending(session: WaveSession) {
        dropPending(session, session.pendingConfirmations.keys.toList())
    }

    /** 撤掉这几张卡：删记录、deferred 用 null 了结、让 webview 收卡（**不**回包）。 */
    private fun dropPending(session: WaveSession, ids: List<String>) {
        for (id in ids) {
            val pending = session.pendingConfirmations.remove(id) ?: continue
            pending.deferred.complete(null)
            Edt.invokeLater {
                session.postMessage(
                    "hideConfirmation",
                    buildJsonObject { put("confirmationId", id) },
                )
            }
        }
    }

    /** Called when the webview sends a confirmationResponse command. */
    suspend fun resolveConfirmation(session: WaveSession, confirmationId: String, approved: Boolean, decision: JsonObject?) {
        val pending = session.pendingConfirmations.remove(confirmationId) ?: run {
            LOG.warn("No pending confirmation for id=$confirmationId")
            return
        }
        if (approved) {
            pending.deferred.complete(decision ?: buildJsonObject { put("behavior", "allow") })
        } else {
            pending.deferred.complete(buildJsonObject {
                put("behavior", "deny")
                put("message", "用户拒绝了操作")
            })
            // Reject path also aborts
            try { session.agent?.abortMessage() } catch (e: StdioClientException) {
                LOG.warn("abortMessage after deny failed: ${e.message}")
            }
        }
        Edt.invokeLater {
            session.postMessage("focusInput", JsonObject(emptyMap()))
            session.postMessage("scrollToBottom", JsonObject(emptyMap()))
        }
    }

    /** True when the tool request is an ExitPlanMode plan approval (JB renders its preview in the editor tab). */
    internal fun isPlanApproval(toolName: String): Boolean = toolName == EXIT_PLAN_MODE

    /**
     * Plan content to route to the editor-tab preview column, or null when no preview should be
     * shown. Only ExitPlanMode requests with non-blank content render a preview; other tools keep
     * their plan content (if any) inside the confirmation dialog instead.
     */
    internal fun planPreviewFor(isPlanApproval: Boolean, planContent: String?): String? =
        if (isPlanApproval) planContent?.takeIf { it.isNotBlank() } else null

    /**
     * Builds the showConfirmation payload posted to the webview. For ExitPlanMode the planContent
     * is stripped (the plan is already rendered in the editor-tab preview column), which shrinks
     * the confirmation dialog to just the options row. Other tools keep planContent in the payload
     * so the shared webview renders the in-dialog preview (VS Code/desktop behavior).
     */
    internal fun buildConfirmationPayload(
        confirmationId: String,
        toolName: String,
        confirmationType: String,
        toolInput: JsonElement?,
        planContent: String?,
        suggestedPrefix: String?,
        hidePersistentOption: Boolean,
        permissionMode: String?,
        outsideSafeZoneDirectory: String?,
        oldContent: String?,
    ): JsonObject {
        val planApproval = isPlanApproval(toolName)
        return buildJsonObject {
            put("confirmationId", confirmationId)
            put("toolName", toolName)
            put("confirmationType", confirmationType)
            if (toolInput != null) put("toolInput", toolInput)
            if (!planApproval && planContent != null) put("planContent", planContent)
            if (suggestedPrefix != null) put("suggestedPrefix", suggestedPrefix)
            put("hidePersistentOption", hidePersistentOption)
            if (permissionMode != null) put("permissionMode", permissionMode)
            if (outsideSafeZoneDirectory != null) put("outsideSafeZoneDirectory", outsideSafeZoneDirectory)
            if (oldContent != null) put("oldContent", oldContent)
        }
    }

    private fun confirmationTypeFor(toolName: String): String = when (toolName) {
        "Edit", "Write", "MultiEdit", "NotebookEdit" -> "代码修改待确认"
        "Bash", "BashOutput", "PowerShell" -> "命令执行待确认"
        "ExitPlanMode", "EnterPlanMode" -> "计划待确认"
        "AskUserQuestion" -> "问题待回答"
        else -> "操作待确认"
    }
}
