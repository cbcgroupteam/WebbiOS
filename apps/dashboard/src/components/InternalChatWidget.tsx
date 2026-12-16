import { useState, useEffect } from 'react';
import { MessageSquare, Minimize2 } from 'lucide-react';
import { webbios } from '../api';

export function buildInternalChatIframeUrl(botId: string): string {
  const safeId = encodeURIComponent(String(botId || '').trim());
  // Never pass JWT or bearer tokens in iframe query strings; same-origin app uses host session storage.
  return `/apps/chatbot/chat/${safeId}?hideHeader=true`;
}

export const InternalChatWidget = () => {
  const [isOpen, setIsOpen] = useState(false);
  const [internalBot, setInternalBot] = useState<any>(null);
  const [isLoading, setIsLoading] = useState(true);

  // Load internal bot profile on mount
  useEffect(() => {
    const fetchBot = async () => {
      try {
        const profiles = await webbios.chatbot.getProfiles();
        const activeInternalBot = profiles.find(p => p.type === 'internal' && p.isActive);
        if (activeInternalBot) {
          setInternalBot(activeInternalBot);
        }
      } catch (error) {
        console.error('Failed to fetch internal bot', error);
      } finally {
        setIsLoading(false);
      }
    };
    fetchBot();
  }, []);

  // If loading or no bot found, don't render anything
  if (isLoading || !internalBot) {
    return null;
  }

  const themeColor = internalBot.themeColor || '#6366f1';
  const botName = internalBot.name || 'AI Assistant';
  
  const getPositionClass = () => {
    switch (internalBot.position) {
      case 'bottom-left': return 'bottom-6 left-6';
      case 'middle-right': return 'top-1/2 -translate-y-1/2 right-6';
      case 'middle-left': return 'top-1/2 -translate-y-1/2 left-6';
      case 'top-right': return 'top-[80px] right-6';
      case 'top-left': return 'top-[80px] left-6';
      case 'bottom-right':
      default: return 'bottom-6 right-6';
    }
  };

  const getIframeUrl = () => buildInternalChatIframeUrl(internalBot.id);

  return (
    <div className={`fixed ${getPositionClass()} z-[9999] font-sans`}>
      {/* Floating Button */}
      {!isOpen && (
        <button
          onClick={() => setIsOpen(true)}
          className="w-14 h-14 rounded-full flex items-center justify-center text-white shadow-lg hover:shadow-xl transition-transform hover:scale-105 active:scale-95"
          style={{ backgroundColor: themeColor }}
        >
          {internalBot.avatarUrl ? (
            <img 
              src={internalBot.avatarUrl.startsWith('/') ? `https://cdn.webbios.dev${internalBot.avatarUrl}` : internalBot.avatarUrl} 
              alt={botName} 
              className="w-full h-full rounded-full object-cover" 
            />
          ) : (
            <MessageSquare size={24} />
          )}
        </button>
      )}

      {/* Chat Window */}
      {isOpen && (
        <div className="w-[380px] h-[600px] max-h-[80vh] flex flex-col bg-white dark:bg-slate-900 rounded-2xl shadow-2xl overflow-hidden border border-gray-100 dark:border-slate-800 animate-in slide-in-from-bottom-5 fade-in duration-200">
          
          {/* Header */}
          <div 
            className="px-4 py-3 text-white flex items-center justify-between shrink-0"
            style={{ backgroundColor: themeColor }}
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 bg-white/20 backdrop-blur-md rounded-full flex items-center justify-center font-bold text-sm overflow-hidden shrink-0">
                {internalBot.avatarUrl ? (
                  <img src={internalBot.avatarUrl.startsWith('/') ? `https://cdn.webbios.dev${internalBot.avatarUrl}` : internalBot.avatarUrl} alt="Avatar" className="w-full h-full object-cover" />
                ) : (
                  botName.charAt(0).toUpperCase()
                )}
              </div>
              <div className="min-w-0">
                <h4 className="font-semibold text-sm leading-tight truncate">{botName}</h4>
                <p className="text-[11px] text-white/80 truncate">{internalBot.description || 'Internal Assistant'}</p>
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button 
                onClick={() => setIsOpen(false)}
                className="p-1.5 hover:bg-white/20 rounded-md transition-colors"
              >
                <Minimize2 size={16} />
              </button>
            </div>
          </div>

          {/* Iframe Area */}
          <div className="flex-1 bg-white relative">
             <iframe
               src={getIframeUrl()}
               className="w-full h-full border-none absolute top-0 left-0"
               allow="clipboard-write"
               title="Chatbot"
             />
          </div>

        </div>
      )}
    </div>
  );
};
