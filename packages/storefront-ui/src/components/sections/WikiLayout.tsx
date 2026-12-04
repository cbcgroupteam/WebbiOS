import React, { useState, useEffect } from 'react';
import { Search, Menu, X, ChevronRight, FileText, Moon, Sun, Globe, ChevronDown } from 'lucide-react';
import { Container } from '../shared/Container';

export interface WikiLayoutProps {
  id: string;
  header: {
    logoText?: string;
    logoImage?: string;
    enableSearch?: boolean;
    searchPlaceholder?: string;
    searchScope?: string;
  };
  sidebar: {
    title?: string;
    menuId?: string;
  };
  footer: {
    copyright?: string;
  };
  // Data injected by the engine
  wikiData?: {
    currentDocument?: any;
    folders?: any[];
    documents?: any[];
    currentLanguage?: string;
    defaultLanguage?: string;
    availableLanguages?: any[];
    availableLanguages?: any[];
    documentTranslations?: any[];
  };
  isEmbed?: boolean;
}

export function WikiLayout({ id, header, sidebar, footer, wikiData, isEmbed }: WikiLayoutProps) {
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);

  // Mock data if wikiData is not provided
  const folders = wikiData?.folders || [
    { id: '1', name: 'Introduction', order: 1 },
    { id: '2', name: 'SDK Setup', order: 2 },
    { id: '3', name: 'SDK Reference', order: 3 },
  ];

  const documents = wikiData?.documents || [
    { id: 'd1', folderId: '1', title: 'Getting Started', slug: 'getting-started' },
    { id: 'd2', folderId: '1', title: 'Architecture Overview', slug: 'architecture' },
    { id: 'd3', folderId: '2', title: 'Installation', slug: 'installation' },
    { id: 'd4', folderId: '2', title: 'Authentication', slug: 'auth' },
    { id: 'd5', folderId: '3', title: 'Classes', slug: 'classes' },
    { id: 'd6', folderId: '3', title: 'Interfaces', slug: 'interfaces' },
  ];

  const currentDoc = wikiData?.currentDocument || {
    id: 'd1',
    folderId: '1',
    title: 'Getting Started',
    contentHtml: `
      <p>Welcome to the WebbiOS Developer Platform! WebbiOS is a powerful <strong>open-source platform</strong> designed to solve real-world infrastructure challenges.</p>
      
      <h2 id="architecture">The WebbiOS Architecture</h2>
      <p>WebbiOS is built from the ground up for the Edge. It consists of four independent pillars:</p>
      <ul>
        <li><strong>The Kernel API:</strong> The heart of WebbiOS running on Cloudflare Edge.</li>
        <li><strong>Universal Dashboard:</strong> Your control plane.</li>
        <li><strong>Themes:</strong> The presentation layer.</li>
        <li><strong>Apps:</strong> The extensibility engine.</li>
      </ul>

      <h2 id="what-you-can-build">What can you build?</h2>
      <p>Literally anything. The micro-frontend architecture allows you to inject custom React applications straight into the dashboard.</p>

      <h3 id="prerequisites">Prerequisites</h3>
      <p>Before you begin, make sure you have the following installed:</p>
      <pre><code>npm install -g pnpm\npnpm install -g wrangler</code></pre>
    `,
    updatedAt: new Date().toISOString()
  };

  // Extract headers for Table of Contents
  const extractHeaders = (html: string) => {
    const regex = /<h([23])\s*(?:id="([^"]*)")?[^>]*>(.*?)<\/h[23]>/g;
    let match;
    const headers = [];
    while ((match = regex.exec(html)) !== null) {
      const title = match[3].replace(/<[^>]+>/g, '');
      headers.push({
        level: parseInt(match[1]),
        id: match[2] || title.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        title
      });
    }
    return headers;
  };
  const tocHeaders = currentDoc?.contentHtml ? extractHeaders(currentDoc.contentHtml) : [];

  // Pagination Logic
  const orderedFolders = [...folders].sort((a, b) => a.order - b.order);
  const flatDocs = orderedFolders.flatMap(f => documents.filter(d => d.folderId === f.id));
  const currentIndex = flatDocs.findIndex(d => d.id === currentDoc?.id);
  const prevDoc = currentIndex > 0 ? flatDocs[currentIndex - 1] : null;
  const nextDoc = currentIndex < flatDocs.length - 1 && currentIndex >= 0 ? flatDocs[currentIndex + 1] : null;
  const currentFolder = currentDoc ? folders.find(f => f.id === currentDoc.folderId) : null;

  // i18n Helpers
  const currentLangObj = wikiData?.availableLanguages?.find(l => l.code === wikiData?.currentLanguage) || { code: 'vi', nativeName: 'VN' };
  
  const getLink = (slug: string) => {
    const isDefault = wikiData?.currentLanguage === wikiData?.defaultLanguage;
    return isDefault ? `/${slug}` : `/${wikiData?.currentLanguage}/${slug}`;
  };

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-[#0f1117] font-sans text-slate-900 dark:text-slate-200">
      {/* Top Header */}
      {!isEmbed && (
      <header className="sticky top-0 z-40 w-full border-b border-slate-200 dark:border-slate-800/60 bg-white/80 dark:bg-[#0f1117]/80 backdrop-blur-md">
        <div className="max-w-[1400px] mx-auto w-full px-4 sm:px-6 lg:px-8">
          <div className="flex h-16 items-center justify-between">
            <div className="flex items-center gap-4">
              <button 
                className="lg:hidden p-2 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md"
                onClick={() => setIsSidebarOpen(!isSidebarOpen)}
              >
                {isSidebarOpen ? <X size={20} /> : <Menu size={20} />}
              </button>
              <a href={getLink('')} className="flex items-center gap-3 font-semibold text-lg text-slate-900 dark:text-white">
                {header.logoImage && <img src={header.logoImage} alt="Logo" className="w-7 h-7" />}
                {!header.logoImage && <div className="w-7 h-7 bg-blue-600 rounded-md flex items-center justify-center text-white font-bold text-xs">W</div>}
                <span>{header.logoText || 'Trung tâm trợ giúp WebbiOS'}</span>
              </a>
            </div>

            {header.enableSearch && (
              <div className="flex-1 max-w-md ml-8 hidden lg:block">
                <div className="relative flex items-center w-full h-9 rounded-md border border-slate-300 dark:border-slate-700/80 bg-slate-100/50 dark:bg-slate-900/50 overflow-hidden hover:border-slate-400 dark:hover:border-slate-600 transition-colors cursor-text">
                  <div className="grid place-items-center h-full w-10 text-slate-400">
                    <Search size={15} />
                  </div>
                  <div className="flex-1 text-sm text-slate-500 dark:text-slate-400">
                    {header.searchPlaceholder || "Search..."}
                  </div>
                  <div className="px-2 flex items-center h-full border-l border-slate-200 dark:border-slate-700/80">
                    <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-500 bg-white dark:bg-slate-800 px-1.5 py-0.5 rounded border border-slate-200 dark:border-slate-700">Ctrl K</span>
                  </div>
                </div>
              </div>
            )}
            
            <div className="flex items-center gap-2">
              <div className="relative group">
                <button className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md transition-colors">
                  <Globe size={16} />
                  <span className="hidden sm:inline">{currentLangObj.nativeName}</span>
                  <ChevronDown size={14} className="opacity-50" />
                </button>
                <div className="absolute right-0 top-full mt-1 w-32 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md shadow-lg opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 origin-top-right z-50">
                  <div className="py-1">
                    {(wikiData?.availableLanguages || [{code: 'vi', nativeName: 'Tiếng Việt'}, {code: 'en', nativeName: 'English'}]).map(lang => {
                      const trans = (wikiData?.documentTranslations || []).find(t => t.languageCode === lang.code);
                      const targetSlug = trans ? trans.slug : (currentDoc?.slug || '');
                      const href = lang.code === wikiData?.defaultLanguage ? `/${targetSlug}` : `/${lang.code}/${targetSlug}`;
                      const isActive = lang.code === (wikiData?.currentLanguage || 'vi');
                      
                      return (
                        <a 
                          key={lang.code}
                          href={href}
                          className={`block w-full text-left px-4 py-2 text-sm ${isActive ? 'text-blue-600 dark:text-blue-400 bg-blue-50/50 dark:bg-blue-900/20 font-medium' : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-blue-600 dark:hover:text-blue-400'}`}
                        >
                          {lang.nativeName}
                        </a>
                      );
                    })}
                  </div>
                </div>
              </div>
              
              <button id="theme-toggle" className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md transition-colors border border-transparent dark:border-slate-800">
                <Moon size={16} className="hidden dark:block" />
                <Sun size={16} className="block dark:hidden" />
                <span id="theme-text" className="hidden sm:inline">Light</span>
              </button>
            </div>
          </div>
        </div>
      </header>
      )}

      {/* Main Layout */}
      <div className="flex-1 max-w-[1400px] mx-auto w-full px-4 sm:px-6 lg:px-8 flex">
        
        {/* Left Sidebar */}
        {!isEmbed && (
        <aside 
          className={`fixed inset-y-0 left-0 z-30 w-64 mt-16 bg-white dark:bg-[#0f1117] border-r border-slate-200 dark:border-slate-800/60 transition-transform duration-300 lg:static lg:translate-x-0 lg:mt-0 lg:h-[calc(100vh-4rem)] ${isSidebarOpen ? 'translate-x-0' : '-translate-x-full'}`}
        >
          <div className="h-full overflow-y-auto py-6 lg:pr-4">
            <nav className="space-y-6">
              {orderedFolders.map(folder => (
                <div key={folder.id} className="space-y-1">
                  <h4 className="flex items-center justify-between gap-2 font-semibold text-sm text-slate-900 dark:text-white px-3 py-2 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800/50 rounded-md mx-2 transition-colors">
                    <span>{folder.name}</span>
                    <ChevronRight size={14} className="text-slate-400 transform rotate-90" />
                  </h4>
                  <ul className="space-y-0.5 mt-1">
                    {documents.filter(d => d.folderId === folder.id).map(doc => {
                      const isActive = currentDoc?.id === doc.id;
                      return (
                        <li key={doc.id}>
                          <a 
                            href={getLink(doc.slug)} 
                            className={`flex items-center gap-2 px-3 py-1.5 mx-2 rounded-md text-sm transition-colors ${
                              isActive
                                ? 'text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-900/40 font-medium'
                                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800/50'
                            }`}
                          >
                            {doc.title}
                          </a>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </nav>
          </div>
        </aside>
        )}

        {/* Content Area */}
        <main className="flex-1 w-full min-w-0">
          <div className={`py-8 md:px-8 lg:px-12 max-w-3xl mx-auto lg:ml-0 lg:mr-auto ${isEmbed ? 'px-0' : 'px-4'}`}>
            
            {/* Breadcrumbs */}
            {!isEmbed && currentFolder && currentDoc && (
              <div className="flex items-center gap-2 text-sm text-slate-500 dark:text-slate-400 mb-8 font-medium">
                <span className="hover:text-slate-900 dark:hover:text-slate-200 cursor-pointer">{header.logoText || 'Docs'}</span>
                <ChevronRight size={14} />
                <span className="hover:text-slate-900 dark:hover:text-slate-200 cursor-pointer">{currentFolder.name}</span>
              </div>
            )}

            {currentDoc ? (
              <article>
                <header className="mb-10">
                  <h1 className="text-3xl md:text-4xl font-extrabold text-slate-900 dark:text-white tracking-tight">
                    {currentDoc.title}
                  </h1>
                </header>
                
                <div 
                  className="prose prose-slate dark:prose-invert max-w-none 
                  prose-headings:font-bold prose-headings:tracking-tight
                  prose-a:text-blue-600 dark:prose-a:text-blue-400 prose-a:font-medium prose-a:no-underline hover:prose-a:underline
                  prose-img:rounded-lg prose-img:border prose-img:border-slate-200 dark:prose-img:border-slate-800
                  prose-pre:bg-slate-900 prose-pre:border prose-pre:border-slate-800
                  prose-code:text-blue-600 dark:prose-code:text-blue-300 prose-code:bg-blue-50 dark:prose-code:bg-blue-900/20 prose-code:px-1.5 prose-code:py-0.5 prose-code:rounded-md prose-code:font-normal prose-code:before:content-none prose-code:after:content-none"
                  dangerouslySetInnerHTML={{ __html: currentDoc.contentHtml || '' }}
                />

                {/* Pagination */}
                <div className="mt-16 pt-8 border-t border-slate-200 dark:border-slate-800/60 flex flex-col sm:flex-row justify-between gap-4">
                  {prevDoc ? (
                    <a href={getLink(prevDoc.slug)} className="flex-1 flex flex-col p-4 rounded-xl border border-slate-200 dark:border-slate-800/60 hover:border-slate-300 dark:hover:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/30 transition-all text-left group">
                      <span className="text-xs font-semibold text-slate-500 dark:text-slate-400 flex items-center gap-1 mb-1">
                        <ChevronRight size={14} className="rotate-180 transform transition-transform group-hover:-translate-x-1" />
                        Previous
                      </span>
                      <span className="text-blue-600 dark:text-blue-400 font-medium">{prevDoc.title}</span>
                    </a>
                  ) : <div className="hidden sm:block flex-1"></div>}
                  
                  {nextDoc ? (
                    <a href={getLink(nextDoc.slug)} className="flex-1 flex flex-col p-4 rounded-xl border border-slate-200 dark:border-slate-800/60 hover:border-slate-300 dark:hover:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/30 transition-all text-right group">
                      <span className="text-xs font-semibold text-slate-500 dark:text-slate-400 flex items-center justify-end gap-1 mb-1">
                        Next
                        <ChevronRight size={14} className="transition-transform group-hover:translate-x-1" />
                      </span>
                      <span className="text-blue-600 dark:text-blue-400 font-medium">{nextDoc.title}</span>
                    </a>
                  ) : <div className="hidden sm:block flex-1"></div>}
                </div>
              </article>
            ) : (
              <div className="flex flex-col items-center justify-center h-64 text-center">
                <FileText size={48} className="text-slate-300 dark:text-slate-700 mb-4" />
                <h2 className="text-xl font-semibold text-slate-700 dark:text-slate-300">Document not found</h2>
                <p className="text-slate-500 mt-2">The document you are looking for does not exist or has been removed.</p>
              </div>
            )}
          </div>
        </main>

        {/* Right Sidebar (Table of Contents) */}
        {!isEmbed && tocHeaders.length > 0 && (
          <aside className="hidden xl:block w-64 flex-shrink-0 relative">
            <div className="sticky top-16 h-[calc(100vh-4rem)] overflow-y-auto py-10 pl-6">
              <h4 className="font-semibold text-slate-900 dark:text-white mb-4 text-sm">On this page</h4>
              <ul className="space-y-3 border-l border-slate-200 dark:border-slate-800">
                {tocHeaders.map((header, idx) => (
                  <li key={idx}>
                    <a 
                      href={`#${header.id}`} 
                      className={`block -ml-px border-l-2 pl-4 text-sm transition-colors ${
                        idx === 0 
                          ? 'border-blue-600 dark:border-blue-500 text-blue-600 dark:text-blue-400 font-medium' 
                          : 'border-transparent text-slate-600 dark:text-slate-400 hover:border-slate-400 dark:hover:border-slate-500 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                      style={{ paddingLeft: header.level === 3 ? '1.5rem' : '1rem' }}
                    >
                      {header.title}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          </aside>
        )}
      </div>

      {/* Mobile overlay */}
      {!isEmbed && isSidebarOpen && (
        <div 
          className="fixed inset-0 z-20 bg-slate-900/50 backdrop-blur-sm lg:hidden"
          onClick={() => setIsSidebarOpen(false)}
        />
      )}
    </div>
  );
}
