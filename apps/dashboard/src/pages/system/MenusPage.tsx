import { useState, useEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import {  Plus, Pencil, Trash2, GripVertical, ChevronDown , HelpCircle } from 'lucide-react';
import { Button, Input, Combobox, IconPicker, Modal, UI_ICON_STROKE } from '@webbios/ui';
import { webbios } from '../../api';
import * as LucideIcons from 'lucide-react';

interface MenuTranslation {
  en: string;
  vi: string;
  isCategory?: boolean;
}

interface MenuItem {
  id: string;
  label: string;
  translations?: MenuTranslation | string;
  path: string | null;
  icon: string | null;
  parentId: string | null;
  permissionSlug: string | null;
  position: number;
  isVisible: boolean;
  isSystem?: boolean;
  isBeta?: boolean;
  isCategory?: boolean;
  children?: MenuItem[];
}


// Flat item used for rendering the tree as a list
interface FlatItem {
  id: string;
  parentId: string | null;
  depth: number;
  item: MenuItem;
  isCategory: boolean;
  hasChildren: boolean;
}

export default function MenusPage() {
  const { t } = useTranslation();
  const [menus, setMenus] = useState<MenuItem[]>([]);
  const [permissions, setPermissions] = useState<{value: string, label: string}[]>([]);
  const [systemLanguages, setSystemLanguages] = useState<{code: string, label: string}[]>([]);
  const [loading, setLoading] = useState(true);
  
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  
  const [formData, setFormData] = useState({
    title: '',
    translations: [] as { lang: string, value: string }[],
    path: '',
    icon: '',
    parentId: '',
    permissionId: '',
    position: 0,
    isActive: true,
    isCategory: false,
    isSystem: false
  });

  // Drag state
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{ id: string; position: 'before' | 'after' | 'child' } | null>(null);
  const dragCounter = useRef(0);

  const fetchMenus = async () => {
    try {
      setLoading(true);
      const res = await webbios.menus.getMenus();
      setMenus(res.data);
      window.dispatchEvent(new CustomEvent('menusUpdated'));
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  const fetchPermissions = async () => {
    try {
      const res = await webbios.permissions.getPermissions();
      setPermissions([
        { value: '', label: t('system.menus.modal.noPermission') },
        ...res.data.map((p: any) => ({
          value: p.id,
          label: `${p.slug} - ${p.name}`
        }))
      ]);
    } catch (err) {
      console.error(err);
    }
  };

  const fetchLanguages = async () => {
    try {
      // Fetch dynamic languages from settings API
      const [langsRes, settingsData] = await Promise.all([
        (webbios as any).client.get('/settings/languages'),
        webbios.settings.getSettings()
      ]);

      if (langsRes && langsRes.data) {
        let activeLangsStr = settingsData['site.active_languages'];
        let activeLangs: any[] = [];
        if (typeof activeLangsStr === 'string') {
          try { activeLangs = JSON.parse(activeLangsStr); } catch (e) {}
        } else if (Array.isArray(activeLangsStr)) {
          activeLangs = activeLangsStr;
        }

        const enabledCodes = activeLangs.map((al: any) => al.code);
        const filteredLangs = langsRes.data.filter((l: any) => enabledCodes.includes(l.code));
        
        setSystemLanguages(filteredLangs.map((l: any) => ({ code: l.code, label: l.name })));
      }
    } catch (err) {
      console.error(err);
      // Fallback
      setSystemLanguages([
        { code: 'en', label: 'English' },
        { code: 'vi', label: 'Tiếng Việt' }
      ]);
    }
  };

  useEffect(() => {
    fetchMenus();
    fetchPermissions();
    fetchLanguages();
  }, []);

  // Flatten tree to a list with depth info
  const flattenTree = useCallback((items: MenuItem[], depth: number = 0, parentId: string | null = null): FlatItem[] => {
    const result: FlatItem[] = [];
    const sorted = [...items].sort((a, b) => (a.position || 0) - (b.position || 0));
    for (const item of sorted) {
      const isCategory = item.isCategory === true || (item as any).isCategory === 1 || (item as any).is_category === true || (item as any).is_category === 1 || false;
      const hasChildren = (item.children && item.children.length > 0) || false;
      result.push({ id: item.id, parentId: item.parentId ?? parentId, depth, item, isCategory, hasChildren });
      if (item.children && item.children.length > 0) {
        result.push(...flattenTree(item.children, depth + 1, item.id));
      }
    }
    return result;
  }, []);

  const flatItems = flattenTree(menus);

  // Build parentOptions for the modal
  const parentOptions = [
    { value: '', label: t('system.menus.modal.rootMenu') },
    ...flatItems
      .filter(fi => fi.id !== editingId)
      .map(fi => ({
        value: fi.id,
        label: '  '.repeat(fi.depth) + fi.item.label
      }))
  ];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const payload = {
        label: formData.title,
        isCategory: formData.isCategory,
        translations: JSON.stringify(
          formData.translations.reduce((acc, curr) => {
            if (curr.lang && curr.value) acc[curr.lang] = curr.value;
            return acc;
          }, {} as Record<string, string>)
        ),
        path: formData.path || '',
        icon: formData.icon || null,
        parentId: formData.parentId || null,
        permissionSlug: formData.permissionId || null,
        position: formData.position,
        isVisible: formData.isActive
      };

      if (editingId) {
        await webbios.menus.updateMenu(editingId, payload);
      } else {
        await webbios.menus.createMenu(payload);
      }
      setIsModalOpen(false);
      fetchMenus();
    } catch (err: any) {
      alert(err.message || t('system.menus.errorSaving'));
    }
  };

  const handleDelete = async (id: string) => {
    if (!confirm(t('system.menus.confirmDelete'))) return;
    try {
      await webbios.menus.deleteMenu(id);
      fetchMenus();
    } catch (err: any) {
      alert(err.message || t('system.menus.errorDeleting'));
    }
  };

  const openAddModal = (parentId: string = '') => {
    setEditingId(null);
    setFormData({
      title: '',
      translations: [],
      path: '',
      icon: '',
      parentId,
      permissionId: '',
      position: 0,
      isActive: true,
      isCategory: false,
      isSystem: false
    });
    setIsModalOpen(true);
  };

  const openEditModal = (m: MenuItem) => {
    setEditingId(m.id);
    let transArr: { lang: string, value: string }[] = [];
    let isCategory = m.isCategory === true || (m as any).isCategory === 1 || (m as any).is_category === true || (m as any).is_category === 1 || false;
    if (m.translations) {
      try {
        const transObj = typeof m.translations === 'string' ? JSON.parse(m.translations) : m.translations;
        transArr = Object.entries(transObj)
          .filter(([, v]) => typeof v === 'string' && v)
          .map(([lang, value]) => ({ lang, value: value as string }));
      } catch (e) {}
    }
    setFormData({
      title: m.label || (m as any).title || '',
      translations: transArr,
      path: m.path || '',
      icon: m.icon || '',
      parentId: m.parentId || '',
      permissionId: m.permissionSlug || '',
      position: m.position,
      isActive: m.isVisible !== false,
      isCategory,
      isSystem: m.isSystem || false
    });
    setIsModalOpen(true);
  };

  // ============ DRAG & DROP ============

  // Collect all descendant IDs of a given item
  const getDescendantIds = (id: string): string[] => {
    const result: string[] = [];
    const children = flatItems.filter(fi => fi.parentId === id);
    for (const child of children) {
      result.push(child.id);
      result.push(...getDescendantIds(child.id));
    }
    return result;
  };

  const handleDragStart = (e: React.DragEvent, id: string) => {
    setDragId(id);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', id);
  };

  const handleDragEnd = () => {
    setDragId(null);
    setDropIndicator(null);
    dragCounter.current = 0;
  };

  const handleDragOver = (e: React.DragEvent, targetId: string) => {
    e.preventDefault();
    if (!dragId || dragId === targetId) return;
    
    // Prevent dropping onto own descendants
    const descendants = getDescendantIds(dragId);
    if (descendants.includes(targetId)) return;

    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const y = e.clientY - rect.top;
    const height = rect.height;

    // Top 25% = before, bottom 25% = after, middle 50% = child
    if (y < height * 0.25) {
      setDropIndicator({ id: targetId, position: 'before' });
    } else if (y > height * 0.75) {
      setDropIndicator({ id: targetId, position: 'after' });
    } else {
      setDropIndicator({ id: targetId, position: 'child' });
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    // Only clear if actually leaving the element
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const x = e.clientX;
    const y = e.clientY;
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
      setDropIndicator(null);
    }
  };

  const handleDrop = async (e: React.DragEvent, targetId: string) => {
    e.preventDefault();
    if (!dragId || dragId === targetId || !dropIndicator) return;

    // Prevent dropping onto own descendants
    const descendants = getDescendantIds(dragId);
    if (descendants.includes(targetId)) return;

    const targetItem = flatItems.find(fi => fi.id === targetId);
    if (!targetItem) return;

    const position = dropIndicator.position;

    // Build the new order
    // We need to work with the full tree structure
    // Step 1: Remove dragItem from its current location
    const removeFromTree = (items: MenuItem[], idToRemove: string): { remaining: MenuItem[], removed: MenuItem | null } => {
      let removed: MenuItem | null = null;
      const remaining: MenuItem[] = [];
      for (const item of items) {
        if (item.id === idToRemove) {
          removed = item;
        } else {
          const childResult = removeFromTree(item.children || [], idToRemove);
          if (childResult.removed) removed = childResult.removed;
          remaining.push({ ...item, children: childResult.remaining });
        }
      }
      return { remaining, removed };
    };

    const { remaining, removed } = removeFromTree(menus, dragId);
    if (!removed) return;

    // Step 2: Insert removed item at the new position
    const insertIntoTree = (items: MenuItem[], targetIdStr: string, pos: 'before' | 'after' | 'child', itemToInsert: MenuItem): MenuItem[] => {
      const result: MenuItem[] = [];
      for (const item of items) {
        if (item.id === targetIdStr) {
          if (pos === 'before') {
            result.push({ ...itemToInsert, parentId: item.parentId, children: itemToInsert.children });
            result.push({ ...item, children: insertIntoTree(item.children || [], targetIdStr + '__skip', pos, itemToInsert) });
          } else if (pos === 'after') {
            result.push({ ...item, children: insertIntoTree(item.children || [], targetIdStr + '__skip', pos, itemToInsert) });
            result.push({ ...itemToInsert, parentId: item.parentId, children: itemToInsert.children });
          } else {
            // child - add as first child
            result.push({
              ...item,
              children: [{ ...itemToInsert, parentId: item.id, children: itemToInsert.children }, ...(item.children || [])]
            });
          }
        } else {
          result.push({ ...item, children: insertIntoTree(item.children || [], targetIdStr, pos, itemToInsert) });
        }
      }
      return result;
    };

    const newTree = insertIntoTree(remaining, targetId, position, removed);

    // Step 3: Flatten and collect all {id, parentId, position} for batch update
    const collectOrder = (items: MenuItem[], parentId: string | null): { id: string, parentId: string | null, position: number }[] => {
      const result: { id: string, parentId: string | null, position: number }[] = [];
      const sorted = items; // already in the correct order from insertIntoTree
      sorted.forEach((item, index) => {
        result.push({ id: item.id, parentId, position: index });
        if (item.children && item.children.length > 0) {
          result.push(...collectOrder(item.children, item.id));
        }
      });
      return result;
    };

    const reorderPayload = collectOrder(newTree, null);

    // Optimistic update
    setDragId(null);
    setDropIndicator(null);

    try {
      await webbios.menus.reorderMenus(reorderPayload);
      await fetchMenus();
    } catch (err: any) {
      alert('Error reordering: ' + err.message);
      await fetchMenus(); // revert
    }
  };

  // ============ RENDER ============

  const renderFlatItem = (fi: FlatItem) => {
    const { id, depth, item, isCategory: isCat, hasChildren } = fi;
    const IconComp = item.icon && (LucideIcons as any)[item.icon] ? (LucideIcons as any)[item.icon] : null;
    const isDragging = dragId === id;
    const isDropTarget = dropIndicator?.id === id;
    const dropPos = dropIndicator?.position;

    // Don't show drop indicator on self
    const showBefore = isDropTarget && dropPos === 'before' && dragId !== id;
    const showAfter = isDropTarget && dropPos === 'after' && dragId !== id;
    const showChild = isDropTarget && dropPos === 'child' && dragId !== id;

    if (isCat) {
      return (
        <div key={id} className="relative">
          {showBefore && (
            <div className="absolute top-0 left-0 right-0 h-[3px] bg-blue-500 z-10 rounded" style={{ marginLeft: `${depth * 2 + 1}rem` }} />
          )}
          <div
            draggable={!item.isSystem}
            onDragStart={(e) => { if (!item.isSystem) handleDragStart(e, id) }}
            onDragEnd={handleDragEnd}
            onDragOver={(e) => handleDragOver(e, id)}
            onDragLeave={handleDragLeave}
            onDrop={(e) => handleDrop(e, id)}
            className={`flex items-center justify-between py-3 px-4 border-b border-gray-100 dark:border-slate-800 bg-gray-50 dark:bg-slate-800/40 hover:bg-gray-100 dark:hover:bg-slate-800 transition-all ${
              isDragging ? 'opacity-30' : ''
            } ${showChild ? 'bg-blue-50 dark:bg-blue-900/30 ring-2 ring-blue-400 ring-inset' : ''} ${item.isSystem ? 'cursor-default' : ''}`}
            style={{ paddingLeft: `${depth * 2 + 1}rem` }}
          >
            <div className="flex items-center space-x-3 w-full">
              {item.isSystem ? (
                <div className="text-gray-300 dark:text-slate-600 opacity-50 cursor-not-allowed">
                  <GripVertical className="w-4 h-4" />
                </div>
              ) : (
                <div className="cursor-grab text-gray-400 hover:text-gray-600 dark:hover:text-slate-400">
                  <GripVertical className="w-4 h-4" />
                </div>
              )}
              <div className="w-4 h-4" />
              <div className="w-4 h-4" />
              <span className="text-[11px] font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wider">
                {item.label || (item as any).title}
                {item.isSystem && <span className="ml-2 text-[9px] bg-gray-200 dark:bg-slate-700 text-gray-600 dark:text-slate-300 px-1 py-0.5 rounded normal-case tracking-normal">{t('common.systemDefault')}</span>}
              </span>
            </div>
            <div className="flex items-center space-x-2 shrink-0">
              <button onClick={() => openAddModal(item.id)} className="text-gray-400 hover:text-gray-700 dark:hover:text-slate-200" title={t('system.menus.modal.addMenu')}><Plus className="w-4 h-4" /></button>
              <button onClick={() => openEditModal(item)} className="text-blue-500 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"><Pencil className="w-4 h-4" /></button>
              {!item.isSystem && <button onClick={() => handleDelete(item.id)} className="text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300"><Trash2 className="w-4 h-4" /></button>}
            </div>
          </div>
          {showAfter && (
            <div className="absolute bottom-0 left-0 right-0 h-[3px] bg-blue-500 z-10 rounded" style={{ marginLeft: `${depth * 2 + 1}rem` }} />
          )}
        </div>
      );
    }

    return (
      <div key={id} className="relative">
        {showBefore && (
          <div className="absolute top-0 left-0 right-0 h-[3px] bg-blue-500 z-10 rounded" style={{ marginLeft: `${depth * 2 + 1}rem` }} />
        )}
        <div
          draggable={!item.isSystem}
          onDragStart={(e) => { if (!item.isSystem) handleDragStart(e, id) }}
          onDragEnd={handleDragEnd}
          onDragOver={(e) => handleDragOver(e, id)}
          onDragLeave={handleDragLeave}
          onDrop={(e) => handleDrop(e, id)}
          className={`flex items-center justify-between py-3 px-4 border-b border-gray-100 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-gray-50 dark:hover:bg-slate-800/60 transition-all ${
            isDragging ? 'opacity-30' : ''
          } ${showChild ? 'bg-blue-50 dark:bg-blue-900/30 ring-2 ring-blue-400 ring-inset' : ''} ${item.isSystem ? 'cursor-default' : ''}`}
          style={{ paddingLeft: `${depth * 2 + 1}rem` }}
        >
            <div className="flex items-center space-x-3">
              {item.isSystem ? (
                <div className="text-gray-300 dark:text-slate-600 opacity-50 cursor-not-allowed">
                  <GripVertical className="w-4 h-4" />
                </div>
              ) : (
                <div className="cursor-grab text-gray-400 hover:text-gray-600 dark:hover:text-slate-400">
                  <GripVertical className="w-4 h-4" />
                </div>
              )}
              {hasChildren ? (
                <div className="w-4 h-4 flex justify-center items-center text-gray-500 dark:text-slate-400">
                  <ChevronDown size={14} strokeWidth={UI_ICON_STROKE} />
                </div>
              ) : (
                <div className="w-4 h-4" />
              )}
              {IconComp ? <IconComp size={16} strokeWidth={UI_ICON_STROKE} className="text-gray-500 dark:text-slate-400" /> : <div className="w-4 h-4" />}
              <span className="text-[13px] font-medium text-gray-800 dark:text-slate-200">
                {item.label || (item as any).title}
                {item.isSystem && <span className="ml-2 text-[10px] bg-gray-100 dark:bg-slate-800 text-gray-500 dark:text-slate-400 px-1.5 py-0.5 rounded border border-gray-200 dark:border-slate-700">{t('common.systemDefault')}</span>}
              </span>
              {item.path && <span className="text-xs text-gray-500 dark:text-slate-400 bg-gray-100 dark:bg-slate-800 px-2 py-0.5 rounded border border-gray-200 dark:border-slate-700">{item.path}</span>}
              {!item.isVisible && <span className="text-xs text-red-500 dark:text-red-400 bg-red-50 dark:bg-red-900/30 px-2 py-0.5 rounded border border-red-100 dark:border-red-800/50">{t('system.menus.hidden')}</span>}
            </div>
          <div className="flex items-center space-x-2">
            <button onClick={() => openAddModal(item.id)} className="text-gray-400 hover:text-gray-700 dark:hover:text-slate-200" title={t('system.menus.modal.addMenu')}><Plus className="w-4 h-4" /></button>
            <button onClick={() => openEditModal(item)} className="text-blue-500 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"><Pencil className="w-4 h-4" /></button>
            {!item.isSystem && <button onClick={() => handleDelete(item.id)} className="text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300"><Trash2 className="w-4 h-4" /></button>}
          </div>
        </div>
        {showAfter && (
          <div className="absolute bottom-0 left-0 right-0 h-[3px] bg-blue-500 z-10 rounded" style={{ marginLeft: `${depth * 2 + 1}rem` }} />
        )}
      </div>
    );
  };

  return (
    <div className="space-y-6 font-sans">
      <div className="flex justify-between items-center">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-bold text-cf-text dark:text-slate-100 flex items-center gap-2">
            {t('system.menus.title')}
          </h1>
            <button
              onClick={() => window.dispatchEvent(new CustomEvent('webbios:open-support', { detail: { docId: t('system.menusGuideDocId') } }))}
              className="text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 transition-colors focus:outline-none mt-1"
              title={t('common.viewGuide', 'View user guide')}
            >
              <HelpCircle size={18} strokeWidth={UI_ICON_STROKE} />
            </button>
          </div>
          <p className="text-sm text-cf-gray-text dark:text-slate-400 mt-1">{t('system.menus.description')}</p>
        </div>
        <Button onClick={() => openAddModal()} className="flex items-center gap-2">
          <Plus className="w-4 h-4" /> {t('system.menus.addMenuLevel1')}
        </Button>
      </div>

      <div className="bg-white dark:bg-slate-900 shadow rounded-lg overflow-hidden border border-cf-border dark:border-slate-800 relative">
        {loading ? (
          <div className="p-8 text-center text-gray-500 dark:text-slate-400">{t('system.menus.loading')}</div>
        ) : (
          <div className="flex flex-col">
            <div className="bg-gray-50 dark:bg-slate-800/80 py-3 px-4 border-b border-gray-200 dark:border-slate-800 font-medium text-xs text-gray-500 dark:text-slate-400 uppercase tracking-wider">
              {t('system.menus.structure')}
            </div>
            {flatItems.length > 0 ? (
              <div>
                {flatItems.map(fi => renderFlatItem(fi))}
              </div>
            ) : (
              <div className="p-8 text-center text-gray-500 dark:text-slate-400">No menus found.</div>
            )}
          </div>
        )}
      </div>

      <Modal 
        isOpen={isModalOpen} 
        onClose={() => setIsModalOpen(false)} 
        title={editingId ? t('system.menus.modal.editMenu') : t('system.menus.modal.addMenu')}
        maxWidth="2xl"
        footer={
          <>
            <Button type="button" variant="outline" onClick={() => setIsModalOpen(false)}>
              {t('common.actions.cancel')}
            </Button>
            <Button type="submit" form="menu-form">
              {t('common.actions.save')}
            </Button>
          </>
        }
      >
        <form id="menu-form" onSubmit={handleSubmit} className="space-y-4">
              
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">{t('system.menus.modal.titleFallback')}</label>
                  <Input value={formData.title} onChange={e => setFormData({...formData, title: e.target.value})} required />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">{t('system.menus.modal.path')}</label>
                  <Input value={formData.path} onChange={e => setFormData({...formData, path: e.target.value})} placeholder={t('system.menus.placeholders.path')} disabled={formData.isSystem} className={formData.isSystem ? 'bg-gray-100 dark:bg-slate-800 text-gray-500 dark:text-slate-500 cursor-not-allowed' : ''} />
                </div>
              </div>

              {systemLanguages.length > 1 && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <label className="block text-sm font-medium text-gray-700 dark:text-slate-300">
                      Bản dịch (Translations)
                    </label>
                    <Button 
                      type="button" 
                      variant="outline" 
                      onClick={() => setFormData({...formData, translations: [...formData.translations, { lang: '', value: '' }]})}
                      className="h-8 text-xs px-3"
                    >
                      <Plus className="w-3.5 h-3.5 mr-1.5" /> Thêm bản dịch
                    </Button>
                  </div>
                  
                  {formData.translations.length > 0 && (
                    <div className="space-y-2 bg-gray-50 dark:bg-slate-800/50 p-3 rounded border border-gray-100 dark:border-slate-800">
                      {formData.translations.map((trans, index) => (
                        <div key={index} className="flex items-center gap-2">
                          <div className="w-1/3">
                            <select
                              value={trans.lang}
                              onChange={(e) => {
                                const newTrans = [...formData.translations];
                                newTrans[index].lang = e.target.value;
                                setFormData({...formData, translations: newTrans});
                              }}
                              className="w-full bg-white dark:bg-slate-900 border border-cf-border dark:border-slate-700 rounded-md text-sm py-2 px-3 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:text-slate-200"
                            >
                              <option value="">-- Chọn ngôn ngữ --</option>
                              {systemLanguages.map(lang => (
                                <option key={lang.code} value={lang.code} disabled={formData.translations.some((t, i) => i !== index && t.lang === lang.code)}>
                                  {lang.label} ({lang.code})
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="flex-1">
                            <Input
                              value={trans.value}
                              onChange={(e) => {
                                const newTrans = [...formData.translations];
                                newTrans[index].value = e.target.value;
                                setFormData({...formData, translations: newTrans});
                              }}
                              placeholder="Nhập bản dịch..."
                            />
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              const newTrans = [...formData.translations];
                              newTrans.splice(index, 1);
                              setFormData({...formData, translations: newTrans});
                            }}
                            className="p-2 text-gray-400 hover:text-red-500 dark:hover:text-red-400 focus:outline-none"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">{t('system.menus.modal.parentMenu')}</label>
                  <Combobox 
                    options={parentOptions} 
                    value={formData.parentId} 
                    onChange={val => setFormData({...formData, parentId: val})} 
                    placeholder={t('common.placeholders.select')}
                    disabled={formData.isSystem}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">{t('system.menus.modal.permissionId')}</label>
                  <Combobox 
                    options={permissions} 
                    value={formData.permissionId} 
                    onChange={val => setFormData({...formData, permissionId: val})} 
                    searchable={permissions.length > 10} 
                    placeholder={t('common.placeholders.select')}
                    searchPlaceholder={t('common.placeholders.search')}
                    disabled={formData.isSystem}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">{t('system.menus.modal.icon')}</label>
                  <IconPicker 
                    value={formData.icon} 
                    onChange={val => setFormData({...formData, icon: val})} 
                    title={t('common.placeholders.selectIconTitle')}
                    placeholder={t('system.menus.placeholders.icon')} 
                    searchPlaceholder={t('common.placeholders.search')} 
                    clearText={t('common.actions.none')}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">{t('system.menus.modal.position')}</label>
                  <Input type="number" value={formData.position as any} onChange={e => setFormData({...formData, position: parseInt(e.target.value)})} />
                </div>
              </div>

              <div className="flex items-center space-x-6 pt-2">
                <div className="flex items-center space-x-2">
                  <input type="checkbox" id="isActive" checked={formData.isActive} onChange={e => setFormData({...formData, isActive: e.target.checked})} className="w-4 h-4 text-blue-600 dark:text-blue-500 rounded border-gray-300 dark:border-slate-600 dark:bg-slate-800" />
                  <label htmlFor="isActive" className="text-sm font-medium text-gray-700 dark:text-slate-300">{t('system.menus.modal.isActive')}</label>
                </div>
                <div className="flex items-center space-x-2">
                  <input type="checkbox" id="isCategory" checked={formData.isCategory} onChange={e => setFormData({...formData, isCategory: e.target.checked})} className="w-4 h-4 text-purple-600 dark:text-purple-500 rounded border-gray-300 dark:border-slate-600 dark:bg-slate-800" />
                  <label htmlFor="isCategory" className="text-sm font-medium text-gray-700 dark:text-slate-300">{t('system.menus.modal.isCategoryLabel')}</label>
                </div>
              </div>

            </form>
      </Modal>
    </div>
  );
}
