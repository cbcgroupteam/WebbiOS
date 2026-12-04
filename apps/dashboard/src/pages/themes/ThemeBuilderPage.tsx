import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@webbios/ui';
import { Save, Eye, ArrowLeft, Layout, Type, Palette as PaletteIcon, Settings } from 'lucide-react';

export default function ThemeBuilderPage() {
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState('sections');

  return (
    <div className="h-screen w-full flex flex-col overflow-hidden bg-background">
      {/* Top Navbar */}
      <header className="h-14 border-b flex items-center justify-between px-4 bg-card shrink-0">
        <div className="flex items-center gap-4">
          <Button variant="ghost" onClick={() => navigate(-1)}>
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div className="font-semibold">Corporate 01 <span className="text-muted-foreground font-normal text-sm ml-2">Đang chỉnh sửa</span></div>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline">
            <Eye className="h-4 w-4 mr-2" />
            Xem trước
          </Button>
          <Button>
            <Save className="h-4 w-4 mr-2" />
            Lưu thay đổi
          </Button>
        </div>
      </header>

      <div className="flex flex-1 overflow-hidden">
        {/* Left Sidebar (Settings) */}
        <aside className="w-80 border-r bg-card flex flex-col">
          <div className="flex w-full border-b">
            <button 
              className={`flex-1 py-3 text-sm font-medium ${activeTab === 'sections' ? 'border-b-2 border-primary text-primary' : 'text-muted-foreground'}`}
              onClick={() => setActiveTab('sections')}
            >
              Sections
            </button>
            <button 
              className={`flex-1 py-3 text-sm font-medium ${activeTab === 'theme' ? 'border-b-2 border-primary text-primary' : 'text-muted-foreground'}`}
              onClick={() => setActiveTab('theme')}
            >
              Theme Settings
            </button>
          </div>
            
          <div className="flex-1 overflow-y-auto">
            {activeTab === 'sections' && (
              <div className="p-4 space-y-4">
                <div className="text-sm font-medium mb-4">Các Section đang có</div>
                <div className="space-y-2">
                  {['Header', 'Hero Section', 'Services', 'Footer'].map((section, idx) => (
                    <div key={idx} className="p-3 border rounded-md bg-background flex items-center justify-between cursor-move hover:border-primary transition-colors">
                      <div className="flex items-center gap-2">
                        <Layout className="h-4 w-4 text-muted-foreground" />
                        <span className="text-sm">{section}</span>
                      </div>
                      <Settings className="h-4 w-4 text-muted-foreground cursor-pointer hover:text-foreground" />
                    </div>
                  ))}
                </div>
                <Button variant="outline" className="w-full mt-4 border-dashed">
                  + Thêm Section
                </Button>
              </div>
            )}
              
            {activeTab === 'theme' && (
              <div className="p-4 space-y-6">
                <div>
                  <div className="flex items-center gap-2 text-sm font-medium mb-4">
                    <PaletteIcon className="h-4 w-4" />
                    Màu sắc (Colors)
                  </div>
                  <div className="space-y-3">
                    <div className="flex justify-between items-center">
                      <span className="text-sm">Primary</span>
                      <div className="w-8 h-8 rounded-full bg-blue-600 border cursor-pointer"></div>
                    </div>
                    <div className="flex justify-between items-center">
                      <span className="text-sm">Secondary</span>
                      <div className="w-8 h-8 rounded-full bg-slate-600 border cursor-pointer"></div>
                    </div>
                  </div>
                </div>
                
                <div className="pt-4 border-t">
                  <div className="flex items-center gap-2 text-sm font-medium mb-4">
                    <Type className="h-4 w-4" />
                    Font chữ (Typography)
                  </div>
                  <div className="p-2 border rounded text-sm text-center cursor-pointer hover:bg-muted">
                    Inter (Sans-serif)
                  </div>
                </div>
              </div>
            )}
          </div>
        </aside>

        {/* Right Canvas (Preview) */}
        <main className="flex-1 bg-muted/30 p-8 overflow-auto flex justify-center items-start">
          <div className="w-full max-w-[1200px] min-h-[800px] bg-white rounded-lg shadow-sm border overflow-hidden flex flex-col relative">
            <div className="absolute inset-0 flex items-center justify-center bg-slate-50/80 z-10 backdrop-blur-[1px]">
              <div className="text-center">
                <Layout className="h-12 w-12 text-muted-foreground mx-auto mb-4 opacity-50" />
                <p className="text-lg font-medium text-muted-foreground">Khu vực Preview</p>
                <p className="text-sm text-muted-foreground max-w-[300px] mx-auto mt-2">
                  Storefront UI Component sẽ được render tại đây dựa trên file theme.json
                </p>
              </div>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
