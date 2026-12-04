import * as React from 'react';
import { AlertTriangle, Info, Loader2 } from 'lucide-react';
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
  title = 'Xác nhận hành động',
  description = 'Bạn có chắc chắn muốn thực hiện hành động này?',
  confirmText = 'Xác nhận',
  cancelText = 'Hủy',
  variant = 'danger',
  loading = false,
  icon,
  maxWidth = 'sm',
}: ModalConfirmProps) {
  const variantConfig = {
    danger: {
      icon: <AlertTriangle className="h-5 w-5 text-red-600 dark:text-red-400 shrink-0" />,
      buttonVariant: 'danger' as const,
      headerClass: 'text-red-600 dark:text-red-400',
    },
    warning: {
      icon: <AlertTriangle className="h-5 w-5 text-amber-500 dark:text-amber-400 shrink-0" />,
      buttonVariant: 'primary' as const,
      headerClass: 'text-amber-600 dark:text-amber-400',
    },
    info: {
      icon: <Info className="h-5 w-5 text-blue-600 dark:text-blue-400 shrink-0" />,
      buttonVariant: 'primary' as const,
      headerClass: 'text-blue-600 dark:text-blue-400',
    },
  }[variant];

  const headerIcon = icon || variantConfig.icon;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth={maxWidth}
      title={
        <div className={`flex items-center space-x-2 font-medium ${variantConfig.headerClass}`}>
          {headerIcon}
          <span>{title}</span>
        </div>
      }
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose} disabled={loading}>
            {cancelText}
          </Button>
          <Button
            type="button"
            variant={variantConfig.buttonVariant}
            disabled={loading}
            onClick={onConfirm}
          >
            {loading && <Loader2 className="h-4 w-4 animate-spin mr-1.5" />}
            {confirmText}
          </Button>
        </>
      }
    >
      <div className="text-sm text-cf-text dark:text-slate-300 leading-relaxed">
        {description}
      </div>
    </Modal>
  );
}
