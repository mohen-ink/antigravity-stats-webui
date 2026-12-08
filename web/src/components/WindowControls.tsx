import React, { useEffect, useState } from 'react';
import { Copy, Minus, Pin, Square, X } from 'lucide-react';
import { getDesktopWindow, hideDesktopToTray, isTauriRuntime } from '../utils/tauri';

interface WindowControlsProps {
  minimizeToTray: boolean;
  onRequestClose: () => void;
}

export const WindowControls: React.FC<WindowControlsProps> = ({
  minimizeToTray,
  onRequestClose,
}) => {
  const [maximized, setMaximized] = useState(false);
  const [pinned, setPinned] = useState(false);

  useEffect(() => {
    const win = getDesktopWindow();
    if (!win) return;

    let active = true;
    const syncState = async () => {
      try {
        const [isMax, isPin] = await Promise.all([win.isMaximized(), win.isAlwaysOnTop()]);
        if (active) {
          setMaximized(isMax);
          setPinned(isPin);
        }
      } catch {
        // ignore
      }
    };

    syncState();
    let unlisten: (() => void) | null = null;
    win
      .onResized(() => {
        win
          .isMaximized()
          .then((v) => {
            if (active) setMaximized(v);
          })
          .catch(() => {});
      })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {});

    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, []);

  if (!isTauriRuntime()) return null;

  const handleTogglePin = async () => {
    const win = getDesktopWindow();
    if (!win) return;
    const next = !pinned;
    try {
      await win.setAlwaysOnTop(next);
      setPinned(next);
    } catch {
      // ignore
    }
  };

  const handleMinimize = () => {
    if (minimizeToTray) {
      hideDesktopToTray().catch(() => {});
    } else {
      getDesktopWindow()?.minimize().catch(() => {});
    }
  };

  const handleToggleMaximize = async () => {
    const win = getDesktopWindow();
    if (!win) return;
    try {
      await win.toggleMaximize();
      const isMax = await win.isMaximized();
      setMaximized(isMax);
    } catch {
      // ignore
    }
  };

  const handleClose = () => {
    onRequestClose();
  };

  return (
    <div className="flex items-center gap-0.5 ml-1">
      <button
        type="button"
        onClick={handleTogglePin}
        title={pinned ? '取消窗口置顶' : '窗口置顶'}
        className={`h-7 w-7 rounded-md inline-flex items-center justify-center transition-colors ${
          pinned
            ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
            : 'text-zinc-500 dark:text-zinc-400 hover:bg-zinc-200/70 dark:hover:bg-white/[0.07] hover:text-zinc-900 dark:hover:text-zinc-100'
        }`}
      >
        <Pin className={`w-3.5 h-3.5 transition-transform ${pinned ? 'rotate-45' : ''}`} />
      </button>

      <button
        type="button"
        onClick={handleMinimize}
        title={minimizeToTray ? '最小化到托盘' : '最小化'}
        className="h-7 w-7 rounded-md inline-flex items-center justify-center text-zinc-500 dark:text-zinc-400 hover:bg-zinc-200/70 dark:hover:bg-white/[0.07] hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
      >
        <Minus className="w-3.5 h-3.5" />
      </button>

      <button
        type="button"
        onClick={handleToggleMaximize}
        title={maximized ? '还原窗口' : '最大化'}
        className="h-7 w-7 rounded-md inline-flex items-center justify-center text-zinc-500 dark:text-zinc-400 hover:bg-zinc-200/70 dark:hover:bg-white/[0.07] hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
      >
        {maximized ? <Copy className="w-3 h-3" /> : <Square className="w-3 h-3" />}
      </button>

      <button
        type="button"
        onClick={handleClose}
        title="关闭"
        className="h-7 w-7 rounded-md inline-flex items-center justify-center text-zinc-500 dark:text-zinc-400 hover:bg-rose-500/90 hover:text-white transition-colors"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};
