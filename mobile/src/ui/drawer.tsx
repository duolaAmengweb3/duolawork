import * as React from 'react';
import { X } from 'lucide-react';
import { Drawer } from 'vaul';
import { cn } from '../../../src/web/lib/cn.js';
import type { MobileSheetProps } from '../../../src/web/lib/mobile-sheet.js';

export function VaulMobileSheet({
  open,
  onOpenChange,
  title,
  description,
  closeLabel = '关闭',
  dismissible = true,
  footer,
  className,
  children
}: MobileSheetProps): React.JSX.Element {
  return (
    <Drawer.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !dismissible) return;
        onOpenChange(nextOpen);
      }}
      dismissible={dismissible}
      repositionInputs={false}
    >
      <Drawer.Portal>
        <Drawer.Overlay className="dw-drawer-overlay fixed inset-0 z-[80] bg-black/45 backdrop-blur-[2px] data-[state=closed]:pointer-events-none" />
        <Drawer.Content
          className={cn(
            'dw-drawer-content fixed inset-x-0 bottom-[var(--keyboard-inset,0px)] z-[81] mx-auto flex max-h-[min(85%,calc(var(--app-height,100dvh)-var(--native-top,0px)-12px))] w-full max-w-[520px] flex-col rounded-t-[24px] border-t border-border bg-popover text-popover-foreground shadow-2xl outline-none data-[state=closed]:pointer-events-none',
            className
          )}
        >
          <div aria-hidden="true" className="mx-auto mt-2.5 mb-1 h-1.5 w-10 shrink-0 rounded-full bg-foreground/15" />
          <div className="flex shrink-0 items-center justify-between gap-3 px-4 py-2">
            <div className="min-w-0 flex-1">
              <Drawer.Title className="m-0 truncate text-[16px] font-semibold tracking-tight text-foreground">
                {title}
              </Drawer.Title>
              <Drawer.Description className={description ? 'mt-0.5 text-[12px] text-muted-foreground' : 'sr-only'}>
                {description || title}
              </Drawer.Description>
            </div>
            <button
              type="button"
              aria-label={closeLabel}
              disabled={!dismissible}
              onClick={() => onOpenChange(false)}
              className="inline-flex size-9 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground active:bg-accent disabled:opacity-40"
            >
              <X className="size-4.5" />
            </button>
          </div>
          <div
            className={cn(
              'min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-4 pt-1',
              footer ? 'pb-3' : 'pb-[calc(18px+var(--keyboard-open-bottom,0px))]'
            )}
          >
            {children}
          </div>
          {footer && (
            <div className="shrink-0 border-t border-border/70 bg-popover px-4 pt-3 pb-[calc(14px+var(--keyboard-open-bottom,0px))]">
              {footer}
            </div>
          )}
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
