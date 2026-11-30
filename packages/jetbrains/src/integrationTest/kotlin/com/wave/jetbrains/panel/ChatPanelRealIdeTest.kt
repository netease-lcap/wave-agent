package com.wave.jetbrains.panel

import com.intellij.driver.client.Driver
import com.intellij.driver.sdk.invokeAction
import com.intellij.driver.sdk.isProjectOpened
import com.intellij.driver.sdk.ui.components.ideFrame
import com.intellij.driver.sdk.ui.components.jcef
import com.intellij.driver.sdk.waitFor
import com.intellij.ide.starter.driver.engine.runIdeWithDriver
import com.intellij.ide.starter.ide.IdeProductProvider
import com.intellij.ide.starter.models.TestCase
import com.intellij.ide.starter.plugins.PluginConfigurator
import com.intellij.ide.starter.project.LocalProjectInfo
import com.intellij.ide.starter.runner.Starter
import org.junit.jupiter.api.Assertions.fail
import org.junit.jupiter.api.Test
import java.awt.Frame
import java.awt.GraphicsEnvironment
import java.awt.Robot
import java.awt.image.BufferedImage
import java.io.File
import java.nio.file.Files
import java.nio.file.Path
import javax.imageio.ImageIO
import kotlin.time.Duration.Companion.minutes

/**
 * 跑技能 `run-jetbrains` 的 harness：开一个真 IntelliJ（IC 2024.2）装上本插件，
 * 打开 Wave 工具窗口，等 webview 渲染出来，然后截图。
 *
 * 跑法（见 .wave/skills/run-jetbrains/SKILL.md）：
 * ```
 * WAVE_E2E_SHOT_DIR=<目录> pnpm jb:test:ui -- --tests "*ChatPanelRealIdeTest*"
 * ```
 * 它不发送消息、不调模型：从启动到「能看见输入框」为止，所以一次跑下来零计费。
 *
 * 断言只到「webview 里的输入框存在」为止——这是「插件起来了、JCEF 页面活着」的
 * 最小证据。截图给人看，抓不到图不算失败（跟 VS Code 侧同一个约定）。
 */
class ChatPanelRealIdeTest {

    @Test
    fun `open the Wave tool window and shoot it`() {
        val projectDir = tempProject()

        newContext(LocalProjectInfo(projectDir)).runIdeWithDriver().useDriverAndCloseIde {
            waitFor(2.minutes) { isProjectOpened() }
            println("[run-jetbrains] project opened")

            invokeAction(OPEN_WAVE_ACTION)
            // 工具窗口 + JCEF + CLI 会话三件事都在这个窗口里等：机器慢时 90s 也见过。
            awaitJcef("the chat composer", WEBVIEW_READY_MS) { jcefExists(COMPOSER) }
            println("[run-jetbrains] webview ready, dom=${jcefDom().length} chars")
            takeShot("01-panel.png")

            // 首屏的空态/欢迎卡可能比输入框晚一帧，再等一会儿抓第二张。
            Thread.sleep(SETTLE_MS)
            takeShot("02-panel-settled.png")
        }
    }

    // --- driver helpers -----------------------------------------------------

    private fun Driver.jcefDom(): String {
        var html = ""
        ideFrame { jcef { html = dom } }
        return html
    }

    private fun Driver.jcefExists(selector: String): Boolean {
        var found = false
        ideFrame { jcef { found = exist(selector) } }
        return found
    }

    /**
     * 轮询 DOM 直到条件成立。驱动没法直接求值 JS（`JCefUI.callJs` 是私有的），
     * 所以「界面到了某个状态」永远等于「这个 XPath 能查到」。
     * 选择器必须是 **XPath**：`findElements` 走的是 `document.evaluate`，
     * CSS 选择器会在浏览器里抛错、表现成空结果。
     */
    private fun Driver.awaitJcef(what: String, timeoutMs: Long, probe: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        var lastError: Throwable? = null
        while (System.currentTimeMillis() < deadline) {
            Thread.sleep(500)
            val result = runCatching(probe)
            if (result.getOrDefault(false)) return
            lastError = result.exceptionOrNull() ?: lastError
        }
        val dom = runCatching { jcefDom() }.getOrElse { "‹dom unavailable: $it›" }
        fail<Unit>(
            "timed out after ${timeoutMs / 1000}s waiting for $what. " +
                "Last probe error: $lastError. " +
                "Webview DOM (${dom.length} chars): " + dom.take(4_000),
        )
    }

    /**
     * 截图，落 `WAVE_E2E_SHOT_DIR`（没设就不截）。
     *
     * Robot 抓的是屏幕像素，被别的窗口盖住的区域只能拍到盖住它的那个——这台机器上
     * 是真人在用的桌面，第一次跑就抓回了他自己的窗口。所以先 `isAlwaysOnTop` +
     * `toFront()` 把 IDE 主窗口压到最前，**并且只抓这个窗口的 rect**。
     * 置顶只在这一下有效，抓完复位，别把测试实例的窗口一直钉在人脸上。
     *
     * 窗口从本进程的 `Frame.getFrames()` 里按面积挑最大的那个（IDE 的主窗口），
     * 不靠驱动内部的 `UiComponent.screenshot`（本套件编译期解析不到），
     * 也不靠 P/Invoke（本机 AV 拦 `Add-Type -MemberDefinition`）。
     */
    private fun takeShot(name: String) {
        val dir = SHOT_DIR ?: return
        val target = File(dir).apply { mkdirs() }.resolve(name)
        val window = raiseMainWindow()
        val image: BufferedImage = try {
            val bounds =
                window?.bounds
                    ?: GraphicsEnvironment.getLocalGraphicsEnvironment().maximumWindowBounds
            Robot().createScreenCapture(bounds)
        } catch (error: Exception) {
            println("[run-jetbrains] screenshot failed: ${error.message}")
            return
        } finally {
            window?.isAlwaysOnTop = false
        }
        ImageIO.write(image, "png", target)
        println("[run-jetbrains] screenshot: $target (${image.width}x${image.height})")
    }

    /** 把 IDE 主窗口置顶并把焦点交回去，返回它；找不到窗口就返回 null（退回整屏）。 */
    private fun raiseMainWindow(): Frame? {
        val frame =
            Frame.getFrames()
                .filter { it.isVisible && it.width > 200 && it.height > 200 }
                .maxByOrNull { it.width.toLong() * it.height }
                ?: return null
        frame.isAlwaysOnTop = true
        frame.toFront()
        frame.requestFocus()
        Thread.sleep(RAISE_SETTLE_MS)
        return frame
    }

    private fun tempProject(): Path {
        val dir = Files.createTempDirectory("wave-jb-panel-")
        val file = dir.resolve("src/demo/Hello.java")
        Files.createDirectories(file.parent)
        Files.writeString(
            file,
            "package demo;\n\npublic class Hello {\n    String greet() {\n        return \"hi\";\n    }\n}\n",
        )
        return dir
    }

    private fun newContext(projectInfo: com.intellij.ide.starter.project.ProjectInfoSpec) =
        Starter.newContext(
            testName = "wavePanel",
            // 与另外两套 UI 套件同一个钉版：Starter 默认的 EAP 253 已过期，
            // 而插件编译基线是 2024.2。
            TestCase(IdeProductProvider.IC, projectInfo = projectInfo).withVersion("2024.2"),
        ).apply {
            PluginConfigurator(this).installPluginFromPath(Path.of(pluginPath()))
            // 驱动通过 JBCefJSQuery 跟 JCEF 页面说话，而 query slot 必须在浏览器
            // 创建**之前**预留——这里的浏览器属于插件（打开工具窗口时才建）。
            // 默认池大小 0，每次 findElement/getDom 都会在 IDE 侧抛
            // IllegalStateException，回给驱动是 "Error on remote driver call"。
            applyVMOptionsPatch {
                addSystemProperty("ide.browser.jcef.jsQueryPoolSize", 100)
            }
        }

    private fun pluginPath(): String =
        requireNotNull(System.getProperty("path.to.build.plugin")) {
            "path.to.build.plugin is not set — run this via the `integrationTest` Gradle task"
        }

    private companion object {
        /** 插件注册的工具窗口动作，见 plugin.xml。 */
        const val OPEN_WAVE_ACTION = "com.wave.jetbrains.openWave"

        /** webview 自己的 testid，与 webview 的 vitest / e2e 同一批钩子；这里写成 XPath。 */
        const val COMPOSER = "//*[@data-testid='message-input']"

        /** IDE 冷启动 + 插件装好 + CLI 会话握手。 */
        const val WEBVIEW_READY_MS = 120_000L

        /** 输入框之后空态/欢迎卡再渲染一帧。 */
        const val SETTLE_MS = 3_000L

        /** setFocus() 之后等窗口动画/重绘稳定再抓像素。 */
        const val RAISE_SETTLE_MS = 1_200L

        val SHOT_DIR: String? = System.getenv("WAVE_E2E_SHOT_DIR")
    }
}
