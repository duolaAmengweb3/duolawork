import * as React from 'react';
import { X } from 'lucide-react';

export interface MobileSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  closeLabel?: string;
  dismissible?: boolean;
  footer?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}

export type MobileSheetComponent = React.ComponentType<MobileSheetProps>;

const MobileSheetContext = React.createContext<MobileSheetComponent | null>(null);

export function MobileSheetProvider({
  component,
  children
}: {
  component: MobileSheetComponent;
  children: React.ReactNode;
}): React.JSX.Element {
  return <MobileSheetContext.Provider value={component}>{children}</MobileSheetContext.Provider>;
}

function FallbackMobileSheet({
  open,
  onOpenChange,
  title,
  closeLabel,
  dismissible = true,
  footer,
  className,
  children
}: MobileSheetProps): React.JSX.Element | null {
  const ref = React.useRef<HTMLDialogElement>(null);
  const headingId = React.useId();

  React.useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={ref}
      aria-labelledby={headingId}
      className={className}
      onCancel={(event) => {
        if (!dismissible) {
          event.preventDefault();
          return;
        }
        onOpenChange(false);
      }}
      onClose={() => {
        if (open) onOpenChange(false);
      }}
      onClick={(event) => {
        if (dismissible && event.target === event.currentTarget) onOpenChange(false);
      }}
    >
      <header className="flex items-center justify-between gap-2 pb-2">
        <h2 id={headingId} className="m-0 text-base font-semibold">
          {title}
        </h2>
        <button
          type="button"
          aria-label={closeLabel || 'Close'}
          disabled={!dismissible}
          onClick={() => onOpenChange(false)}
        >
          <X size={18} />
        </button>
      </header>
      <div className="min-w-0">{children}</div>
      {footer && <footer>{footer}</footer>}
    </dialog>
  );
}

export function MobileSheet(props: MobileSheetProps): React.JSX.Element | null {
  const CustomSheet = React.useContext(MobileSheetContext);
  if (CustomSheet) return <CustomSheet {...props} />;
  return <FallbackMobileSheet {...props} />;
}
