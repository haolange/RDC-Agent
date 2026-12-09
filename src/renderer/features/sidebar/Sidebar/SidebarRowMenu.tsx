import { useI18n } from '../../../i18n';
import { Icon } from '../../../ui/Icon';
import { Menu, type MenuItem } from '../../../ui/Menu';
import { PlainButton } from '../../../ui/PlainButton';
import type { Ref } from 'react';

interface SidebarRowMenuProps {
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: MenuItem[];
  triggerRef: Ref<HTMLButtonElement>;
}

export function SidebarRowMenu({ title, open, onOpenChange, items, triggerRef }: SidebarRowMenuProps) {
  const { t } = useI18n();
  const label = `${t('sidebar.menu')} · ${title}`;

  return (
    <Menu
      open={open}
      onOpenChange={onOpenChange}
      items={items}
      align="end"
      label={label}
      trigger={
        <PlainButton
          ref={triggerRef}
          className="session-item-icon-button"
          aria-haspopup="menu"
          aria-label={label}
          data-tooltip={t('sidebar.menu')}
        >
          <Icon name="more" size={14} />
        </PlainButton>
      }
    />
  );
}
