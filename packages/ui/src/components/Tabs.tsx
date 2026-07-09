import { cn } from "../lib/utils"

interface TabsProps {
  tabs: { id: string; label: React.ReactNode | string }[];
  activeTab: string;
  onChange: (id: string) => void;
  className?: string;
}

export function Tabs({ tabs, activeTab, onChange, className }: TabsProps) {
  return (
    <div className={cn("flex space-x-6 border-b border-cf-border dark:border-slate-800", className)}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          onClick={() => onChange(tab.id)}
          className={cn(
            "pb-3 text-sm font-medium transition-colors relative",
            activeTab === tab.id
              ? "text-primary dark:text-blue-400"
              : "text-cf-gray-text hover:text-cf-text dark:text-slate-400 dark:hover:text-slate-200"
          )}
        >
          {tab.label}
          {activeTab === tab.id && (
            <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-primary rounded-t-full" />
          )}
        </button>
      ))}
    </div>
  )
}
