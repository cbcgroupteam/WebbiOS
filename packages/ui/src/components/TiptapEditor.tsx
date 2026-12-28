// @ts-nocheck
import { UI_ICON_STROKE } from '../lib/icons';
import { Editor } from '@tiptap/core';
import { StarterKit } from '@tiptap/starter-kit';
import { Image as BaseImage } from '@tiptap/extension-image';
import { Link } from '@tiptap/extension-link';
import { Table } from '@tiptap/extension-table';
import { TableRow } from '@tiptap/extension-table-row';
import { TableCell } from '@tiptap/extension-table-cell';
import { TableHeader } from '@tiptap/extension-table-header';
import { Placeholder } from '@tiptap/extension-placeholder';
import TextAlign from '@tiptap/extension-text-align';
import { Bold, Italic, List, ListOrdered, Quote, Code, Image as ImageIcon, Link as LinkIcon, Table as TableIcon, Maximize, Minimize, AlignLeft, AlignCenter, AlignRight, AlignJustify, Eraser, Square, RectangleHorizontal, Undo, Redo } from 'lucide-react';
import { useEffect, useRef, useState, useCallback } from 'react';
import { MediaManager } from './MediaManager';

const ToolbarBtn = ({ onClick, isActive, icon: Icon, title, disabled }: any) => (
  <button
    type="button"
    disabled={disabled}
    onMouseDown={(e) => e.preventDefault()}
    onClick={(e) => { e.preventDefault(); if (!disabled && onClick) onClick(); }}
    className={`p-1.5 rounded-md hover:bg-cf-hover dark:hover:bg-slate-800 transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${isActive ? 'bg-blue-100 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400' : 'text-cf-gray-text dark:text-slate-400 hover:text-cf-text dark:hover:text-white'}`}
    title={title}
  >
    <Icon size={16} strokeWidth={UI_ICON_STROKE} />
  </button>
);

const CustomImage = BaseImage.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      width: {
        default: null,
        parseHTML: (element: any) => element.getAttribute('width'),
        renderHTML: (attributes: any) => {
          if (!attributes.width) return {};
          return { width: attributes.width };
        }
      },
      align: {
        default: 'center',
        parseHTML: (element: any) => element.getAttribute('data-align') || 'center',
        renderHTML: (attributes: any) => {
          if (!attributes.align) return {};
          return { 'data-align': attributes.align };
        }
      },
      hasBorder: {
        default: false,
        parseHTML: (element: any) => element.hasAttribute('data-border'),
        renderHTML: (attributes: any) => {
          if (!attributes.hasBorder) return {};
          return { 'data-border': 'true' };
        }
      }
    };
  },
  renderHTML({ HTMLAttributes }: any) {
    let classes = ['max-w-full', 'h-auto', 'clear-both'];
    
    if (HTMLAttributes['data-border'] === 'true') {
      classes.push('border-2', 'border-gray-300', 'rounded-lg', 'shadow-sm', 'p-1');
    } else {
      classes.push('rounded-lg');
    }

    const align = HTMLAttributes['data-align'] || 'center';
    if (align === 'center') {
      classes.push('block', 'mx-auto');
    } else if (align === 'left') {
      classes.push('float-left', 'mr-6');
    } else if (align === 'right') {
      classes.push('float-right', 'ml-6');
    }

    let style = '';
    const w = HTMLAttributes.width;
    if (w === '100%' || w === '50%') {
      style = `width: ${w};`;
    }

    const mergedAttrs: Record<string, any> = { ...HTMLAttributes, class: classes.join(' ') };
    if (style) mergedAttrs.style = style;
    
    return ['img', mergedAttrs];
  }
});

export interface TiptapEditorProps {
  content: string;
  onChange?: (html: string) => void;
  placeholder?: string;
  minHeight?: string;
  maxHeight?: string;
  enableImage?: boolean;
  enableTable?: boolean;
  enableLinks?: boolean;
  enableHeadings?: boolean;
  clientApi?: any;
}

export function TiptapEditor({ 
  content, 
  onChange,
  placeholder = 'Nhập nội dung...',
  minHeight = '200px',
  maxHeight = '350px',
  enableImage = true,
  enableTable = true,
  enableLinks = true,
  enableHeadings = true,
  clientApi
}: TiptapEditorProps) {
  const editorRef = useRef<HTMLDivElement>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [isMediaOpen, setIsMediaOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [activeFormats, setActiveFormats] = useState({
    bold: false,
    italic: false,
    heading1: false,
    heading2: false,
    heading3: false,
    heading4: false,
    bulletList: false,
    orderedList: false,
    blockquote: false,
    codeBlock: false,
    link: false,
    image: false,
    alignLeft: false,
    alignCenter: false,
    alignRight: false,
    alignJustify: false,
  });

  const updateActiveFormats = useCallback((ed: Editor) => {
    setActiveFormats({
      bold: ed.isActive('bold'),
      italic: ed.isActive('italic'),
      heading1: ed.isActive('heading', { level: 1 }),
      heading2: ed.isActive('heading', { level: 2 }),
      heading3: ed.isActive('heading', { level: 3 }),
      heading4: ed.isActive('heading', { level: 4 }),
      bulletList: ed.isActive('bulletList'),
      orderedList: ed.isActive('orderedList'),
      blockquote: ed.isActive('blockquote'),
      codeBlock: ed.isActive('codeBlock'),
      link: ed.isActive('link'),
      image: ed.isActive('image'),
      alignLeft: ed.isActive({ textAlign: 'left' }),
      alignCenter: ed.isActive({ textAlign: 'center' }),
      alignRight: ed.isActive({ textAlign: 'right' }),
      alignJustify: ed.isActive({ textAlign: 'justify' }),
    });
  }, []);

  useEffect(() => {
    if (!editorRef.current) return;

    const extensions = [
      StarterKit.configure({
        // @ts-ignore
        link: false,
        heading: enableHeadings ? { levels: [1, 2, 3, 4] } : false,
      }),
      TextAlign.configure({
        types: ['heading', 'paragraph'],
      }),
      Placeholder.configure({
        placeholder,
      }),
    ];

    if (enableImage) extensions.push(CustomImage);
    if (enableLinks) extensions.push(Link.configure({ openOnClick: false }));
    if (enableTable) {
      extensions.push(Table.configure({ resizable: true }), TableRow, TableHeader, TableCell);
    }

    const newEditor = new Editor({
      element: editorRef.current,
      extensions,
      content: content || '',
      onUpdate: ({ editor }: any) => {
        if (onChange) {
          onChange(editor.getHTML());
        }
      },
      onSelectionUpdate: ({ editor }: any) => {
        updateActiveFormats(editor);
      },
      onTransaction: ({ editor }: any) => {
        updateActiveFormats(editor);
      },
      editorProps: {
        attributes: {
          class: 'prose dark:prose-invert max-w-none focus:outline-none p-4 text-cf-text bg-white dark:bg-slate-900 dark:text-slate-100 text-sm leading-relaxed tiptap-editor-content',
        },
      },
    });

    setEditor(newEditor);

    return () => {
      newEditor.destroy();
    };
  }, []);

  useEffect(() => {
    if (editor && content !== undefined && content !== editor.getHTML()) {
      editor.commands.setContent(content || '');
    }
  }, [content, editor]);

  const handleImageSelect = async (selectedUrl: string) => {
    if (!editor) return;
    if (selectedUrl) {
      editor.chain().focus().setImage({ src: selectedUrl }).run();
    }
  };

  const setLink = () => {
    if (!editor) return;
    const previousUrl = editor.getAttributes('link').href;
    const url = window.prompt('URL', previousUrl);

    if (url === null) return;
    if (url === '') {
      editor.chain().focus().extendMarkRange('link').unsetLink().run();
      return;
    }

    editor.chain().focus().extendMarkRange('link').setLink({ href: url }).run();
  };

  return (
    <div className={`flex flex-col border border-cf-border dark:border-slate-800 bg-white dark:bg-slate-900 transition-all duration-300 ${isFullscreen ? 'fixed inset-0 z-[100] rounded-none h-screen w-screen p-4' : 'rounded-lg overflow-hidden shadow-sm'}`}>
      <style>{`
        ${isFullscreen ? `
          .ProseMirror { height: calc(100vh - 100px) !important; max-height: none !important; overflow-y: auto !important; outline: none; padding: 1.5rem; }
          .tiptap-editor-content { height: calc(100vh - 100px) !important; max-height: none !important; overflow-y: auto !important; }
        ` : `
          .ProseMirror { max-height: ${maxHeight} !important; min-height: ${minHeight}; overflow-y: auto !important; outline: none; padding: 1rem; }
          .tiptap-editor-content { max-height: ${maxHeight} !important; min-height: ${minHeight}; overflow-y: auto !important; }
        `}
        .tiptap-editor-content h1, .ProseMirror h1 { font-size: 1.75rem; font-weight: 700; margin-top: 1rem; margin-bottom: 0.5rem; line-height: 1.25; }
        .tiptap-editor-content h2, .ProseMirror h2 { font-size: 1.35rem; font-weight: 600; margin-top: 0.85rem; margin-bottom: 0.4rem; line-height: 1.3; }
        .tiptap-editor-content h3, .ProseMirror h3 { font-size: 1.15rem; font-weight: 600; margin-top: 0.75rem; margin-bottom: 0.35rem; }
        .tiptap-editor-content h4, .ProseMirror h4 { font-size: 1rem; font-weight: 600; margin-top: 0.5rem; margin-bottom: 0.25rem; }
        .tiptap-editor-content ul, .ProseMirror ul { list-style-type: disc !important; padding-left: 1.5rem !important; margin-top: 0.5rem; margin-bottom: 0.5rem; }
        .tiptap-editor-content ol, .ProseMirror ol { list-style-type: decimal !important; padding-left: 1.5rem !important; margin-top: 0.5rem; margin-bottom: 0.5rem; }
        .tiptap-editor-content li, .ProseMirror li { margin-bottom: 0.25rem; }
        .tiptap-editor-content blockquote, .ProseMirror blockquote { border-left: 3px solid #3b82f6; padding-left: 0.75rem; color: #4b5563; font-style: italic; margin: 0.75rem 0; }
        .tiptap-editor-content pre, .ProseMirror pre { background-color: #1e293b; color: #f8fafc; padding: 0.75rem; border-radius: 0.375rem; font-family: monospace; }
        .tiptap-editor-content table, .ProseMirror table { border-collapse: collapse; width: 100%; margin: 0.75rem 0; }
        .tiptap-editor-content th, .tiptap-editor-content td, .ProseMirror th, .ProseMirror td { border: 1px solid #cbd5e1; padding: 0.5rem; text-align: left; }
        .tiptap-editor-content th, .ProseMirror th { background-color: #f1f5f9; font-weight: 600; }
        .is-editor-empty:before { color: #9ca3af; content: attr(data-placeholder); float: left; height: 0; pointer-events: none; }
      `}</style>
      
      {editor && (
        <div className="bg-gray-50/80 dark:bg-slate-900 border-b border-cf-border dark:border-slate-800 p-2 flex flex-wrap gap-1 items-center z-10 sticky top-0">
          {enableImage && activeFormats.image ? (
            <>
              <div className="flex items-center gap-1 bg-blue-50 dark:bg-blue-900/20 px-2 py-0.5 rounded-md border border-blue-100 dark:border-blue-900/50">
                <span className="text-xs font-semibold text-blue-600 dark:text-blue-400 mr-1 uppercase">Ảnh:</span>
                <ToolbarBtn onClick={() => editor.chain().focus().updateAttributes('image', { align: 'left' }).run()} isActive={editor.getAttributes('image').align === 'left'} icon={AlignLeft} title="Căn trái" />
                <ToolbarBtn onClick={() => editor.chain().focus().updateAttributes('image', { align: 'center' }).run()} isActive={editor.getAttributes('image').align === 'center' || !editor.getAttributes('image').align} icon={AlignCenter} title="Căn giữa" />
                <ToolbarBtn onClick={() => editor.chain().focus().updateAttributes('image', { align: 'right' }).run()} isActive={editor.getAttributes('image').align === 'right'} icon={AlignRight} title="Căn phải" />
                <div className="w-px h-5 bg-blue-200 dark:bg-blue-800 mx-1" />
                <ToolbarBtn onClick={() => editor.chain().focus().updateAttributes('image', { width: '25%' }).run()} isActive={editor.getAttributes('image').width === '25%'} icon={Square} title="Nhỏ (25%)" />
                <ToolbarBtn onClick={() => editor.chain().focus().updateAttributes('image', { width: '50%' }).run()} isActive={editor.getAttributes('image').width === '50%'} icon={RectangleHorizontal} title="Vừa (50%)" />
                <ToolbarBtn onClick={() => editor.chain().focus().updateAttributes('image', { width: '75%' }).run()} isActive={editor.getAttributes('image').width === '75%'} icon={RectangleHorizontal} title="Lớn (75%)" />
                <ToolbarBtn onClick={() => editor.chain().focus().updateAttributes('image', { width: '100%' }).run()} isActive={editor.getAttributes('image').width === '100%' || !editor.getAttributes('image').width} icon={RectangleHorizontal} title="Đầy đủ (100%)" />
              </div>
              <div className="w-px h-5 bg-cf-border dark:bg-slate-800 mx-1" />
            </>
          ) : (
            <>
              <ToolbarBtn onClick={() => editor.chain().focus().undo().run()} disabled={!editor.can().undo()} icon={Undo} title="Hoàn tác" />
              <ToolbarBtn onClick={() => editor.chain().focus().redo().run()} disabled={!editor.can().redo()} icon={Redo} title="Làm lại" />
              <div className="w-px h-5 bg-cf-border dark:bg-slate-800 mx-1" />
              <ToolbarBtn onClick={() => editor.chain().focus().toggleBold().run()} isActive={activeFormats.bold} icon={Bold} title="In đậm" />
              <ToolbarBtn onClick={() => editor.chain().focus().toggleItalic().run()} isActive={activeFormats.italic} icon={Italic} title="In nghiêng" />
              <div className="w-px h-5 bg-cf-border dark:bg-slate-800 mx-1" />
              <ToolbarBtn onClick={() => editor.chain().focus().setTextAlign('left').run()} isActive={activeFormats.alignLeft} icon={AlignLeft} title="Căn trái" />
              <ToolbarBtn onClick={() => editor.chain().focus().setTextAlign('center').run()} isActive={activeFormats.alignCenter} icon={AlignCenter} title="Căn giữa" />
              <ToolbarBtn onClick={() => editor.chain().focus().setTextAlign('right').run()} isActive={activeFormats.alignRight} icon={AlignRight} title="Căn phải" />
              <ToolbarBtn onClick={() => editor.chain().focus().setTextAlign('justify').run()} isActive={activeFormats.alignJustify} icon={AlignJustify} title="Căn đều" />
              <div className="w-px h-5 bg-cf-border dark:bg-slate-800 mx-1" />
              {enableHeadings && (
                <select
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === 'p') editor.chain().focus().setParagraph().run();
                    else if (val.startsWith('h')) {
                      const level = parseInt(val.replace('h', ''), 10) as any;
                      editor.chain().focus().toggleHeading({ level }).run();
                    }
                  }}
                  value={activeFormats.heading1 ? 'h1' : activeFormats.heading2 ? 'h2' : activeFormats.heading3 ? 'h3' : activeFormats.heading4 ? 'h4' : 'p'}
                  className="h-7 text-xs border border-cf-border dark:border-slate-800 rounded bg-white dark:bg-slate-900 text-cf-text dark:text-white px-2 outline-none"
                >
                  <option value="p">Văn bản thường</option>
                  <option value="h1">Tiêu đề 1</option>
                  <option value="h2">Tiêu đề 2</option>
                  <option value="h3">Tiêu đề 3</option>
                  <option value="h4">Tiêu đề 4</option>
                </select>
              )}
              <div className="w-px h-5 bg-cf-border dark:bg-slate-800 mx-1" />
              <ToolbarBtn onClick={() => editor.chain().focus().toggleBulletList().run()} isActive={activeFormats.bulletList} icon={List} title="Danh sách chấm" />
              <ToolbarBtn onClick={() => editor.chain().focus().toggleOrderedList().run()} isActive={activeFormats.orderedList} icon={ListOrdered} title="Danh sách số" />
              <ToolbarBtn onClick={() => editor.chain().focus().toggleBlockquote().run()} isActive={activeFormats.blockquote} icon={Quote} title="Trích dẫn" />
              <ToolbarBtn onClick={() => editor.chain().focus().toggleCodeBlock().run()} isActive={activeFormats.codeBlock} icon={Code} title="Mã nguồn" />
              <div className="w-px h-5 bg-cf-border dark:bg-slate-800 mx-1" />
              {enableImage && (
                <ToolbarBtn onClick={() => setIsMediaOpen(true)} icon={ImageIcon} title="Chèn hình ảnh từ MediaManager" />
              )}
              {enableLinks && (
                <ToolbarBtn onClick={setLink} isActive={activeFormats.link} icon={LinkIcon} title="Chèn/Sửa liên kết" />
              )}
              {enableTable && (
                <ToolbarBtn onClick={() => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()} icon={TableIcon} title="Chèn bảng" />
              )}
              <ToolbarBtn onClick={() => editor.chain().focus().unsetAllMarks().clearNodes().run()} icon={Eraser} title="Xóa định dạng" />
            </>
          )}
          
          <ToolbarBtn 
            onClick={() => setIsFullscreen(!isFullscreen)} 
            icon={isFullscreen ? Minimize : Maximize} 
            title={isFullscreen ? "Thoát toàn màn hình" : "Toàn màn hình"} 
          />
        </div>
      )}
      
      <div className={`flex-1 bg-white dark:bg-slate-900 cursor-text ${isFullscreen ? 'h-[calc(100vh-100px)] max-h-none overflow-y-auto' : 'overflow-y-auto'}`}>
        <div ref={editorRef} className="h-full" />
      </div>
      
      {enableImage && clientApi && (
        <MediaManager 
          client={clientApi}
          isOpen={isMediaOpen}
          onClose={() => setIsMediaOpen(false)}
          onSelect={handleImageSelect}
        />
      )}
    </div>
  );
}
