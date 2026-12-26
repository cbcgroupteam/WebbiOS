import * as React from 'react';
import { Loader2 } from 'lucide-react';
import { Modal } from './Modal';
import { Button } from './Button';

export interface ModalConfirmProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title?: React.ReactNode;
  description?: React.ReactNode;
  confirmText?: string;
  cancelText?: string;
  variant?: 'danger' | 'warning' | 'info';
  loading?: boolean;
  icon?: React.ReactNode;
  maxWidth?: 'sm' | 'md' | 'lg';
}

export function ModalConfirm({
  isOpen,
  onClose,
  onConfirm,
  title = 'Confirm action',
  description = 'Are you sure you want to proceed?',
  confirmText = 'Confirm',
  cancelText = 'Cancel',
  variant = 'danger',
  loading = false,
  icon,
  maxWidth = 'sm',
}: ModalConfirmProps) {
  const buttonVariant = variant === 'danger' ? 'danger' : 'primary';

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth={maxWidth}
      hideCloseButton
      title={
        <span className="flex items-center gap-2 text-[16px] font-semibold">
          {icon}
          <span>{title}</span>
        </span>
      }
      footer={
        <>
          <Button type="button" variant="secondary" onClick={onClose} disabled={loading}>
            {cancelText}
          </Button>
          <Button
            type="button"
            variant={buttonVariant}
            disabled={loading}
            onClick={onConfirm}
          >
            {loading && <Loader2 className="h-4 w-4 animate-spin" />}
            {confirmText}
          </Button>
        </>
      }
    >
      <div className="text-[14px] text-[var(--ws-muted)] leading-relaxed">
        {description}
      </div>
    </Modal>
  );
}

export const ConfirmDialog = ModalConfirm;
