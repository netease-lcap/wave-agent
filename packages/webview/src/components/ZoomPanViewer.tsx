import React, { useCallback, useEffect, useRef, useState } from "react";
import "../styles/ZoomPanViewer.css";

interface ZoomPanViewerProps {
  isOpen: boolean;
  onClose: () => void;
  /** 查看器里放的是什么（「图表」「图片」）——用作 dialog 的无障碍名。 */
  label: string;
  children: React.ReactNode;
}

const MIN_SCALE = 0.1;
const MAX_SCALE = 5;
const SCALE_STEP = 0.1;

/**
 * 覆盖整个窗口的缩放查看器：滚轮缩放、拖拽平移、「重置」、ESC 或点空白关闭。
 *
 * 两处共用同一套手势与控件 —— markdown 里的 Mermaid 图全屏（`MermaidRenderer`）
 * 与文件面板里的图片大图（`FilePane`，spec desktop-file-panel.md 场景 27）。
 * 调用方只决定「里面放什么」，缩放/位移状态由这里持有，所以两处的百分比读数、
 * 「重置」按钮与底部提示天然一致，用户不必学两遍。
 *
 * 样式在 `styles/ZoomPanViewer.css`：`.fullscreen-*` 那些类名是从
 * `MermaidRenderer.css` 原样搬过来的，别改名（桌面端与远控页各有一处按类名定
 * 字号/字重的覆写）。
 */
export const ZoomPanViewer: React.FC<ZoomPanViewerProps> = ({
  isOpen,
  onClose,
  label,
  children,
}) => {
  const [scale, setScale] = useState(1);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const modalRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  // 关窗时把缩放与位移复位（下次打开从 100%、居中开始）。复位在 render 期做完：
  // isOpen 翻成 false 的同一帧状态就归位，不必再等一次 effect 提交。
  const [wasOpen, setWasOpen] = useState(isOpen);
  if (wasOpen !== isOpen) {
    setWasOpen(isOpen);
    if (!isOpen) {
      setScale(1);
      setPosition({ x: 0, y: 0 });
    }
  }

  const handleWheel = useCallback((e: WheelEvent) => {
    e.preventDefault();
    const delta = e.deltaY > 0 ? -SCALE_STEP : SCALE_STEP;
    setScale((prevScale) =>
      Math.max(MIN_SCALE, Math.min(MAX_SCALE, prevScale + delta)),
    );
  }, []);

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      setIsDragging(true);
      setDragStart({ x: e.clientX - position.x, y: e.clientY - position.y });
    },
    [position],
  );

  const handleMouseMove = useCallback(
    (e: MouseEvent) => {
      if (isDragging) {
        setPosition({
          x: e.clientX - dragStart.x,
          y: e.clientY - dragStart.y,
        });
      }
    },
    [isDragging, dragStart],
  );

  const handleMouseUp = useCallback(() => {
    setIsDragging(false);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };

    if (isOpen) {
      document.addEventListener("keydown", handleKeyDown);
      document.addEventListener("mousemove", handleMouseMove);
      document.addEventListener("mouseup", handleMouseUp);
      const contentEl = contentRef.current;
      if (contentEl) {
        contentEl.addEventListener("wheel", handleWheel, { passive: false });
      }

      return () => {
        document.removeEventListener("keydown", handleKeyDown);
        document.removeEventListener("mousemove", handleMouseMove);
        document.removeEventListener("mouseup", handleMouseUp);
        if (contentEl) {
          contentEl.removeEventListener("wheel", handleWheel);
        }
      };
    }
  }, [isOpen, handleWheel, handleMouseMove, handleMouseUp, onClose]);

  const resetView = () => {
    setScale(1);
    setPosition({ x: 0, y: 0 });
  };

  if (!isOpen) return null;

  return (
    <div
      className="zoom-viewer-modal"
      data-testid="zoom-viewer"
      ref={modalRef}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      onClick={(e) => e.target === modalRef.current && onClose()}
    >
      <div className="fullscreen-header">
        <div className="fullscreen-controls">
          <button
            onClick={resetView}
            className="control-btn"
            title="重置视图"
            data-testid="zoom-viewer-reset"
          >
            <i className="codicon codicon-refresh"></i> 重置
          </button>
          <span className="zoom-info" data-testid="zoom-viewer-scale">
            {Math.round(scale * 100)}%
          </span>
        </div>
        <button onClick={onClose} className="close-btn" title="关闭 (ESC)">
          ✕
        </button>
      </div>

      <div
        className="fullscreen-content"
        data-testid="zoom-viewer-content"
        ref={contentRef}
        onMouseDown={handleMouseDown}
        style={{ cursor: isDragging ? "grabbing" : "grab" }}
      >
        <div
          className="fullscreen-diagram"
          style={{
            transform: `translate(${position.x}px, ${position.y}px) scale(${scale})`,
            transformOrigin: "center center",
          }}
        >
          {children}
        </div>
      </div>

      <div className="fullscreen-help">滚轮缩放 | 拖拽移动 | ESC关闭</div>
    </div>
  );
};
