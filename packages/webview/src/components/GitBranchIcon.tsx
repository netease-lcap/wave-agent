import React from "react";

/**
 * 「Git 工作流」那颗分支图标（16×16 / 描边 1.4 圆头），基准分支触发器与分支列表
 * 共用（`DesktopWorktreeControls`）。
 *
 * 2026-11-17 设计师两条评论（点输入框下方基准分支前的
 * `span.codicon.codicon-git-branch`「这里的图标和」+ 点空态那颗分类图标「这个
 * 保持一致」）把它换成了这份矢量；2026-12-02 空态取消分类、12 张分类图标一起退休，
 * 这颗独立成件搬到这里：几何与用法都不变，颜色仍走 `currentColor`（由所在行决定），
 * 类名由调用方给（不在本件里定排版）。
 */
const STROKE = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.4,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

const GIT_BRANCH_PATHS = [
  "M6 3.5C6 4.32843 5.32843 5 4.5 5C3.67157 5 3 4.32843 3 3.5C3 2.67157 3.67157 2 4.5 2C5.32843 2 6 2.67157 6 3.5Z",
  "M6 12.5C6 13.3284 5.32843 14 4.5 14C3.67157 14 3 13.3284 3 12.5C3 11.6716 3.67157 11 4.5 11C5.32843 11 6 11.6716 6 12.5Z",
  "M13 3.5C13 4.32843 12.3284 5 11.5 5C10.6716 5 10 4.32843 10 3.5C10 2.67157 10.6716 2 11.5 2C12.3284 2 13 2.67157 13 3.5Z",
  "M4.5 5V8.5M4.5 8.5V11M4.5 8.5H7.5C8.56087 8.5 9.94817 8.43132 10.6983 7.68117C11.4485 6.93103 11.5 6.56087 11.5 5.5V5",
];

export const GitBranchIcon: React.FC<{ className?: string }> = ({
  className,
}) => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    aria-hidden="true"
    focusable="false"
    className={className}
  >
    {GIT_BRANCH_PATHS.map((d) => (
      <path key={d} d={d} {...STROKE} />
    ))}
  </svg>
);

export default GitBranchIcon;
