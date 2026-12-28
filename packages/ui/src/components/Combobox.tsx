import { useState, useRef, useEffect, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Check, Search, Plus } from 'lucide-react';
import { uiIconProps } from '../lib/icons';
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export interface ComboboxOption {
  value: string;
  label: string;
}

export interface ComboboxProps {
  options: ComboboxOption[];
  value?: string;
  onChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  searchable?: boolean;
  className?: string;
  disabled?: boolean;
  onCreateOption?: (searchTerm: string) => void;
  createLabel?: string;
}

export function Combobox({
  options = [],
  value,
  onChange,
  placeholder = 'Chọn...',
  searchPlaceholder = 'Tìm kiếm...',
  searchable = true,
  className,
  disabled = false,
  onCreateOption,
  createLabel = 'Thêm mới'
}: ComboboxProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [dropdownPos, setDropdownPos] = useState<{ top: number; left: number; width: number }>({ top: 0, left: 0, width: 0 });
  const wrapperRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const updatePosition = () => {
    if (wrapperRef.current) {
      const rect = wrapperRef.current.getBoundingClientRect();
      setDropdownPos({
        top: rect.bottom + window.scrollY,
        left: rect.left + window.scrollX,
        width: Math.max(rect.width, 160),
      });
    }
  };

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      const target = event.target as Node;
      if (
        wrapperRef.current && !wrapperRef.current.contains(target) &&
        dropdownRef.current && !dropdownRef.current.contains(target)
      ) {
        setIsOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, []);

  useLayoutEffect(() => {
    if (isOpen) {
      updatePosition();
      window.addEventListener('resize', updatePosition);
      window.addEventListener('scroll', updatePosition, true);
      return () => {
        window.removeEventListener('resize', updatePosition);
        window.removeEventListener('scroll', updatePosition, true);
      };
    }
  }, [isOpen]);

  const selectedOption = options.find((o) => o.value === value);

  const filteredOptions = searchable
    ? options.filter((o) => o.label.toLowerCase().includes(searchTerm.toLowerCase()))
    : options;

  const showCreateBtn = !!(onCreateOption && searchTerm.trim() && !options.some(o => o.label.toLowerCase() === searchTerm.trim().toLowerCase()));

  const dropdownMenu = (
    <div
      ref={dropdownRef}
      style={{
        position: 'absolute',
        top: `${dropdownPos.top + 4}px`,
        left: `${dropdownPos.left}px`,
        width: `${dropdownPos.width}px`,
        zIndex: 99999,
      }}
      className="bg-white dark:bg-slate-900 border border-cf-border dark:border-slate-700 rounded-md shadow-xl overflow-hidden animate-in fade-in-50 duration-100"
    >
      {searchable && (
        <div className="p-2 border-b border-cf-border dark:border-slate-700 sticky top-0 bg-white dark:bg-slate-900 z-10">
          <div className="relative">
            <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-gray-400 dark:text-slate-500" />
            <input
              type="text"
              className="w-full pl-9 pr-3 py-2 text-sm bg-transparent border border-cf-border dark:border-slate-700 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500 text-gray-700 dark:text-slate-200 placeholder-gray-400 dark:placeholder-slate-500"
              placeholder={searchPlaceholder}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  if (showCreateBtn && onCreateOption) {
                    onCreateOption(searchTerm.trim());
                    setIsOpen(false);
                    setSearchTerm('');
                  } else if (filteredOptions.length > 0) {
                    onChange(filteredOptions[0].value);
                    setIsOpen(false);
                    setSearchTerm('');
                  }
                }
              }}
              onClick={(e) => e.stopPropagation()}
              autoFocus
            />
          </div>
        </div>
      )}

      <ul className="max-h-60 overflow-auto py-1">
        {filteredOptions.length === 0 && !showCreateBtn ? (
          <li className="px-3 py-2 text-sm text-gray-500 dark:text-slate-400 text-center">Không tìm thấy kết quả</li>
        ) : (
          filteredOptions.map((option) => (
            <li
              key={option.value}
              onClick={() => {
                onChange(option.value);
                setIsOpen(false);
                setSearchTerm('');
              }}
              className={cn(
                'cursor-pointer px-3 py-2 text-sm flex items-center justify-between hover:bg-gray-100 dark:hover:bg-slate-800',
                value === option.value ? 'text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/30 font-medium' : 'text-gray-700 dark:text-slate-300'
              )}
            >
              <span className="truncate">{option.label}</span>
              {value === option.value && <Check className="w-4 h-4 flex-shrink-0 ml-1" />}
            </li>
          ))
        )}

        {onCreateOption && (
          <li
            onClick={() => {
              const name = searchTerm.trim();
              if (name) {
                onCreateOption(name);
              } else {
                const promptName = window.prompt(`Tên ${createLabel.toLowerCase() || 'mới'}:`);
                if (promptName && promptName.trim()) {
                  onCreateOption(promptName.trim());
                }
              }
              setIsOpen(false);
              setSearchTerm('');
            }}
            className="cursor-pointer px-3 py-2.5 text-sm flex items-center space-x-2 text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 border-t border-cf-border dark:border-slate-700 font-medium"
          >
            <Plus className="w-4 h-4 flex-shrink-0" />
            <span className="truncate">
              {searchTerm.trim() ? `${createLabel}: "${searchTerm.trim()}"` : `${createLabel}`}
            </span>
          </li>
        )}
      </ul>
    </div>
  );

  return (
    <div ref={wrapperRef} className={cn('relative w-full', className)}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          if (!isOpen) updatePosition();
          setIsOpen(!isOpen);
        }}
        className={cn(
          'w-full h-[28px] min-h-[28px] ws-touch-target flex items-center justify-between px-[10px] py-0 text-[14px] leading-[1.3] bg-[var(--ws-fill)] text-[var(--ws-ink)] border border-transparent rounded-[8px] transition-colors hover:border-[var(--ws-edge)] focus-visible:outline-none focus-visible:border-[var(--ws-brand)] focus-visible:shadow-[0_0_0_3px_var(--ws-focus-ring)]',
          disabled && 'opacity-50 cursor-not-allowed'
        )}
      >
        <span className="truncate text-left">
          {selectedOption ? selectedOption.label : <span className="text-[var(--ws-muted)]">{placeholder}</span>}
        </span>
        <ChevronDown className="text-[var(--ws-muted)] flex-shrink-0 ml-1" {...uiIconProps('small')} />
      </button>

      {isOpen && typeof document !== 'undefined' && createPortal(dropdownMenu, document.body)}
    </div>
  );
}
