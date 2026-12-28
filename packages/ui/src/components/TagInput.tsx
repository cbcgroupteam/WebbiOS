import { useState, useRef, useEffect, useMemo } from 'react';
import { Search, Tag as TagIcon, Plus, X } from 'lucide-react';
import { uiIconProps } from '../lib/icons';
import { Input } from './Input';

export interface TagInputProps {
  value: string[];
  onChange: (tags: string[]) => void;
  suggestions?: string[];
  placeholder?: string;
  createLabel?: string;
  emptyHint?: string;
  className?: string;
  disabled?: boolean;
}

export function TagInput({
  value = [],
  onChange,
  suggestions = [],
  placeholder = 'Nhập từ khóa tìm kiếm hoặc tạo mới...',
  createLabel = 'Thêm thuộc tính mới',
  emptyHint = 'Chưa có mục nào được chọn. Nhập từ khóa ở ô trên để chọn hoặc tạo mới.',
  className = '',
  disabled = false,
}: TagInputProps) {
  const [searchTerm, setSearchTerm] = useState('');
  const [isOpen, setIsOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleAdd = (tag: string) => {
    const trimmed = tag.trim();
    if (!trimmed) return;
    if (!value.some((item) => item.toLowerCase() === trimmed.toLowerCase())) {
      onChange([...value, trimmed]);
    }
    setSearchTerm('');
    setIsOpen(false);
  };

  const handleRemove = (tagToRemove: string) => {
    onChange(value.filter((item) => item !== tagToRemove));
  };

  const filteredSuggestions = useMemo(() => {
    const query = searchTerm.trim().toLowerCase();
    return suggestions.filter(
      (item) =>
        !value.some((v) => v.toLowerCase() === item.toLowerCase()) &&
        (!query || item.toLowerCase().includes(query))
    );
  }, [suggestions, value, searchTerm]);

  const showCreateOption = useMemo(() => {
    const query = searchTerm.trim();
    if (!query) return false;
    const isAlreadySelected = value.some((v) => v.toLowerCase() === query.toLowerCase());
    const isExactMatchInSuggestions = suggestions.some(
      (s) => s.toLowerCase() === query.toLowerCase()
    );
    return !isAlreadySelected && !isExactMatchInSuggestions;
  }, [searchTerm, value, suggestions]);

  return (
    <div className={`space-y-3 w-full ${className}`}>
      {/* Interactive Input with Autocomplete Popup */}
      <div ref={wrapperRef} className="relative w-full">
        <Input
          type="text"
          disabled={disabled}
          icon={<Search className="text-[var(--ws-muted)]" {...uiIconProps('small')} />}
          value={searchTerm}
          onChange={(e) => {
            setSearchTerm(e.target.value);
            setIsOpen(true);
          }}
          onFocus={() => setIsOpen(true)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (filteredSuggestions.length > 0) {
                handleAdd(filteredSuggestions[0]);
              } else if (showCreateOption) {
                handleAdd(searchTerm);
              }
            }
          }}
          placeholder={placeholder}
          className="text-[14px] font-normal"
        />

        {isOpen && !disabled && (filteredSuggestions.length > 0 || showCreateOption) && (
          <div className="absolute left-0 right-0 top-full mt-1 bg-white dark:bg-slate-900 border border-cf-border dark:border-slate-700 rounded-xl shadow-lg z-50 max-h-60 overflow-y-auto py-1">
            {filteredSuggestions.map((item, idx) => (
              <div
                key={idx}
                onClick={() => handleAdd(item)}
                className="px-4 py-2.5 text-xs font-normal text-cf-text dark:text-slate-200 hover:bg-blue-50 dark:hover:bg-slate-800 cursor-pointer flex items-center justify-between transition-colors"
              >
                <span className="flex items-center space-x-2">
                  <TagIcon className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                  <span>{item}</span>
                </span>
                <span className="text-[10px] text-gray-400">Có sẵn trong hệ thống</span>
              </div>
            ))}

            {showCreateOption && (
              <div
                onClick={() => handleAdd(searchTerm)}
                className="px-4 py-2.5 text-xs font-semibold text-primary hover:bg-blue-50 dark:hover:bg-slate-800 cursor-pointer flex items-center space-x-2 border-t border-cf-border dark:border-slate-800 transition-colors"
              >
                <Plus className="h-4 w-4" />
                <span>
                  {createLabel} <strong>"{searchTerm.trim()}"</strong>
                </span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Selected Chips */}
      <div className="flex flex-wrap gap-2 pt-1">
        {value.map((tag, idx) => (
          <span
            key={idx}
            className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-blue-50 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 border border-blue-100 dark:border-blue-800 shadow-2xs"
          >
            <span>{tag}</span>
            {!disabled && (
              <button
                type="button"
                onClick={() => handleRemove(tag)}
                className="hover:text-red-600 dark:hover:text-red-400 p-0.5 rounded-full transition-colors"
              >
                <X size={13} />
              </button>
            )}
          </span>
        ))}
        {value.length === 0 && emptyHint && (
          <div className="bg-gray-50/70 dark:bg-slate-800/50 p-4 rounded-lg text-center text-xs text-cf-gray-text dark:text-slate-400 w-full border border-dashed border-cf-border dark:border-slate-700">
            {emptyHint}
          </div>
        )}
      </div>
    </div>
  );
}
