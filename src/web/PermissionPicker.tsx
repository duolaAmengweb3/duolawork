import { Check, ChevronDown, Shield } from 'lucide-react';
import { permissionModes, supportsMemberPermissionMode, type MemberRecord, type PermissionMode } from '../shared/types.js';
import { Menu, MenuItem, MenuPopup, MenuTrigger } from './components/ui/menu.js';
import { useI18n } from './lib/i18n.js';

export function PermissionPicker({ value, member, onChange, global }: {
  value: PermissionMode; member?: MemberRecord | null; onChange: (mode: PermissionMode) => void; global?: boolean;
}) {
  const { L } = useI18n();
  const labels = {
    full_access: L('全自动', 'Full access'),
    auto_accept_edits: L('自动编辑，命令先确认', 'Auto edits, ask before commands'),
    approval_required: L('关键操作先问我', 'Ask before key actions'),
    read_only: L('只读', 'Read only')
  };
  return (
    <Menu>
      <MenuTrigger render={<button type="button" className="conversation-permission"
        title={labels[value]}
        aria-label={global ? L('新对话默认权限', 'New conversation permissions') : L('对话权限', 'Conversation permissions')}>
        <Shield size={13} /><span>{labels[value]}</span><ChevronDown size={11} />
      </button>} />
      <MenuPopup align="start" className="bottom-full top-auto mb-1 mt-0 w-52">
        {permissionModes.map(mode => {
          const supported = !member || supportsMemberPermissionMode(member, mode);
          return (
            <MenuItem key={mode} disabled={!supported} className="flex items-start" onClick={() => onChange(mode)}>
              <span className="min-w-0 flex-1">{labels[mode]}{!supported &&
                <small className="block text-muted-foreground">{L('当前成员的接入方式不支持', 'Unavailable for this member')}</small>}
              </span>
              {mode === value && <Check size={12} />}
            </MenuItem>
          );
        })}
      </MenuPopup>
    </Menu>
  );
}
