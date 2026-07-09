import { useState, useEffect, useMemo } from 'react';
import * as LucideIcons from 'lucide-react';
import { Search, ChevronDown } from 'lucide-react';
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export interface IconPickerProps {
  value?: string;
  onChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  title?: string;
  className?: string;
  disabled?: boolean;
  clearText?: string;
}

export function IconPicker({
  value,
  onChange,
  placeholder = 'Select icon...',
  searchPlaceholder = 'Search icon...',
  title = 'Select Icon',
  clearText = 'None',
  className,
  disabled = false
}: IconPickerProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');


  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setIsOpen(false);
    }
    if (isOpen) {
      document.addEventListener('keydown', handleKeyDown);
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = 'unset';
    }
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = 'unset';
    };
  }, [isOpen]);

  const allIconNames = useMemo(() => {
    return Object.keys(LucideIcons.icons || LucideIcons).filter((key) => {
      // Basic check to ensure we only include icon components
      return typeof (LucideIcons as any)[key] === 'function' || typeof (LucideIcons as any)[key] === 'object';
    }).filter(key => key !== 'createLucideIcon' && key !== 'default' && key !== 'icons');
  }, []);

  const filteredIcons = useMemo(() => {
    if (!searchTerm) return allIconNames;
    const lower = searchTerm.toLowerCase();
    return allIconNames.filter(name => name.toLowerCase().includes(lower));
  }, [searchTerm, allIconNames]);

  const SelectedIcon = value && (LucideIcons as any)[value] ? (LucideIcons as any)[value] : null;

  return (
    <div className={cn('relative w-full', className)}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => setIsOpen(true)}
        className={cn(
          'w-full flex items-center justify-between px-3 py-2 text-sm bg-white dark:bg-slate-900 border border-cf-border dark:border-slate-700 rounded-md shadow-sm hover:bg-gray-50 dark:hover:bg-slate-800 focus:outline-none focus:ring-1 focus:ring-blue-500 focus:border-blue-500',
          disabled && 'opacity-50 cursor-not-allowed dark:bg-slate-800 dark:text-slate-500'
        )}
      >
        <span className="flex items-center gap-2 truncate text-gray-700 dark:text-slate-200">
          {SelectedIcon ? (
            <>
              <SelectedIcon className="w-4 h-4" />
              <span>{value}</span>
            </>
          ) : (
            <span className="text-gray-400 dark:text-slate-500">{placeholder}</span>
          )}
        </span>
        <ChevronDown className="w-4 h-4 text-gray-400 dark:text-slate-500" />
      </button>

      {isOpen && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black bg-opacity-50" onClick={() => setIsOpen(false)}>
          <div 
            className="bg-white dark:bg-slate-900 rounded-lg p-4 w-full max-w-3xl h-[80vh] flex flex-col shadow-xl border border-gray-200 dark:border-slate-800"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex justify-between items-center mb-4">
              <h3 className="text-lg font-medium text-gray-900 dark:text-slate-100">{title}</h3>
              <button type="button" onClick={() => setIsOpen(false)} className="text-gray-400 hover:text-gray-500 dark:hover:text-slate-300">
                <span className="sr-only">Close</span>
                &times;
              </button>
            </div>
            
            <div className="relative mb-4 shrink-0">
              <Search className="absolute left-3 top-3 h-5 w-5 text-gray-400 dark:text-slate-500" />
              <input
                type="text"
                className="w-full pl-10 pr-4 py-2.5 text-sm bg-transparent border border-gray-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-900 dark:text-slate-100 placeholder-gray-400 dark:placeholder-slate-500"
                placeholder={searchPlaceholder}
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                autoFocus
              />
            </div>
            
            <div className="flex-1 overflow-y-auto grid grid-cols-4 sm:grid-cols-6 md:grid-cols-8 gap-3 pr-2 content-start">
              {(!searchTerm || clearText.toLowerCase().includes(searchTerm.toLowerCase())) && (
                <button
                  type="button"
                  title={clearText}
                  onClick={() => {
                    onChange('');
                    setIsOpen(false);
                    setSearchTerm('');
                  }}
                  className={cn(
                    'flex flex-col items-center justify-center p-3 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer',
                    !value ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 border border-blue-200 dark:border-blue-800/50' : 'text-gray-600 dark:text-slate-400 border border-transparent hover:border-gray-200 dark:hover:border-slate-700'
                  )}
                >
                  <div className="w-6 h-6 mb-2 border-2 border-dashed border-gray-300 dark:border-slate-600 rounded-md flex items-center justify-center">
                    <span className="text-gray-300 dark:text-slate-600 text-xs">/</span>
                  </div>
                  <span className="text-[10px] truncate w-full text-center">{clearText}</span>
                </button>
              )}
              {filteredIcons.length === 0 && searchTerm && !clearText.toLowerCase().includes(searchTerm.toLowerCase()) ? (
                <div className="col-span-full text-center text-sm text-gray-500 dark:text-slate-400 py-8">No icons found</div>
              ) : (
                filteredIcons.map((name) => {
                  const IconComp = (LucideIcons as any)[name];
                  if (!IconComp) return null;
                  return (
                    <button
                      key={name}
                      type="button"
                      title={name}
                      onClick={() => {
                        onChange(name);
                        setIsOpen(false);
                        setSearchTerm('');
                      }}
                      className={cn(
                        'flex flex-col items-center justify-center p-3 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer',
                        value === name ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 border border-blue-200 dark:border-blue-800/50' : 'text-gray-600 dark:text-slate-400 border border-transparent hover:border-gray-200 dark:hover:border-slate-700'
                      )}
                    >
                      <IconComp className="w-6 h-6 mb-2" />
                      <span className="text-[10px] truncate w-full text-center">{name}</span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
