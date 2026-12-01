import React from "react";
import { PanelKindIcon } from "./PanelKindIcon";
import {
  ContextDirectoryIcon,
  SettingsGlobalIcon,
  SettingsMcpIcon,
} from "./HeaderIcons";

/**
 * 图标条档（`session-rail--compact`）里每张卡的那一枚标识。
 *
 * 原来这里是标题的第一个字（「环」「设」「进」…）。她的原话：「这里如果是卡片的
 * 首字感觉很怪，用图标的形式如何」—— 首字的问题是它在同一列里既不成形（「进」和
 * 「产」的笔画密度差一倍），又和旁边的正文抢同一种「文字」观感；图标才是这一列
 * 该有的识别物。
 *
 * 选件按 skill `icon.md` 的优先级 1：**同一含义复用这一端已确立的资产**，不新画：
 *
 * | 卡 | 图标 | 出处 |
 * | --- | --- | --- |
 * | 环境 | 文件夹 | `ContextDirectoryIcon`（Figma composer-context-directory） |
 * | 设置 | 两条滑杆 | `SettingsGlobalIcon`（设置导航「全局」同款） |
 * | 进度 | 剪贴板清单 | `PanelKindIcon kind="plan"`（计划面板官方图标） |
 * | 后台任务 | 监视器 + `< >` | `PanelKindIcon kind="tasks"`（后台任务面板官方图标） |
 * | 产出 | 折角纸页 | `PanelKindIcon kind="file"`（文件面板官方图标） |
 * | 上下文 | 用量表盘 | 本地自绘（见下） |
 * | 连接器 | 插头 | `SettingsMcpIcon`（设置-MCP 导航同款） |
 *
 * 除「上下文」外全是既有矢量、几何一像素未动；六颗里五颗同一族（16×16 视框 /
 * 1.4 描边 / 圆头圆角 / `currentColor`），摆在一列里不会一大一小。
 *
 * 「上下文」在现有资产里只有 `QuotaIcon` 那张 24 视框的表盘：渲到 16 时描边只有
 * 0.93，放在这一列里明显比左右两颗细一档。这里按同一网格现画一枚 16 视框 / 1.4
 * 描边 / 弧 + 指针的表盘（无文字、无填充、`currentColor`），落在同一族的笔画密度上。
 */
const ContextGaugeIcon: React.FC = () => (
  <svg
    width={16}
    height={16}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.4}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    {/* 表盘：下半个圆 + 左右各留 20° 缺口，圆心 (8, 9.2)、半径 5.2 */}
    <path d="M3.11 12.2A5.2 5.2 0 1 1 12.89 12.2" />
    {/* 指针：指向右上 45°，长度落在半径的 0.72，末端不顶到弧 */}
    <path d="M8 9.2L11.06 6.14" />
  </svg>
);

/**
 * 沙漏 —— 「进度」那张卡的标识。
 *
 * 她的原话：「进度可以用沙漏的形式吗」。原先这里借的是 `PanelKindIcon kind="plan"`
 * （计划面板的剪贴板清单）：那是一颗**面板**图标，说的是「有一张计划/清单」；进度卡
 * 讲的是「走到第几步、还要多久」，沙漏才对得上这层意思。
 *
 * 现有资产里没有沙漏（全仓 + 设计资产库都没有），按 `icon.md` 落到「同一族自绘」：
 * 与 `ContextGaugeIcon` 同网格（16×16 视框）、同描边（1.4 / 圆头圆角）、同 `currentColor`、
 * 无文字无填充。几何（含描边墨迹 11.0×13.6、纵向中心 8.0，落在这一列 11.8–13.4 宽/
 * 12.1–14.1 高的既有区间里）：
 *   · 上下横档 x 3.2→12.8，y 1.9 / 14.1
 *   · 玻璃两侧自 4.35 / 11.65 起，先垂直落到肩部（y 3.5 / 12.5），再收到腰心 (8, 8)
 *   · 腰心两半共用同一点，收颈处不留缝；不加沙粒 —— 16px 下那条沙线会糊成一块实心
 */
const HourglassIcon: React.FC = () => (
  <svg
    width={16}
    height={16}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.4}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    {/* 上横档 / 下横档 */}
    <path d="M3.2 1.9H12.8" />
    <path d="M3.2 14.1H12.8" />
    {/* 上腔：肩部落到腰心 */}
    <path d="M4.35 1.9V3.5C4.35 5 5.9 6.35 8 8C10.1 6.35 11.65 5 11.65 3.5V1.9" />
    {/* 下腔：腰心放回肩部 */}
    <path d="M4.35 14.1V12.5C4.35 11 5.9 9.65 8 8C10.1 9.65 11.65 11 11.65 12.5V14.1" />
  </svg>
);

/** 卡 id → 图标。id 就是 `data-rail-section`（见 `SessionRailCardProps.id`）。 */
const STRIP_ICON_BY_ID: Record<string, React.ReactNode> = {
  environment: <ContextDirectoryIcon />,
  settings: <SettingsGlobalIcon />,
  progress: <HourglassIcon />,
  backgroundTasks: <PanelKindIcon kind="tasks" />,
  outputs: <PanelKindIcon kind="file" />,
  context: <ContextGaugeIcon />,
  connectors: <SettingsMcpIcon />,
};

/**
 * 一枚标识。没登记的卡（别的实例接进来的自定义块）退回原来的首字，不至于空着。
 * 两个分支都是装饰性的：可读名由按钮的 `aria-label` 给，图标本身 `aria-hidden`。
 */
export const SessionRailStripGlyph: React.FC<{
  id: string;
  title: React.ReactNode;
}> = ({ id, title }) => {
  const icon = STRIP_ICON_BY_ID[id];
  if (icon) return <>{icon}</>;
  return <>{typeof title === "string" ? [...title][0] : "•"}</>;
};
