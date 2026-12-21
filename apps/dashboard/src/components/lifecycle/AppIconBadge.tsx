import type { ComponentType } from 'react';
import {
  BookOpen,
  Box,
  Boxes,
  Briefcase,
  Calendar,
  ClipboardList,
  Cpu,
  Database,
  FileText,
  Globe,
  Layers,
  MessageSquare,
  Package,
  Shield,
  ShoppingCart,
  Sparkles,
  Users,
  Wrench,
} from 'lucide-react';
import { normalizeSafeHexColor } from '../../utils/app-store-view-model';

const ICON_REGISTRY: Record<string, ComponentType<{ size?: number; strokeWidth?: number; className?: string }>> = {
  box: Box,
  boxes: Boxes,
  users: Users,
  wrench: Wrench,
  layers: Layers,
  package: Package,
  briefcase: Briefcase,
  globe: Globe,
  'file-text': FileText,
  'message-square': MessageSquare,
  sparkles: Sparkles,
  'shopping-cart': ShoppingCart,
  'clipboard-list': ClipboardList,
  calendar: Calendar,
  'book-open': BookOpen,
  cpu: Cpu,
  database: Database,
  shield: Shield,
};

export interface AppIconBadgeProps {
  icon?: string | null;
  iconBgColor?: string | null;
  size?: 'md' | 'lg';
}

export function AppIconBadge({ icon, iconBgColor, size = 'md' }: AppIconBadgeProps) {
  const token = typeof icon === 'string' ? icon.trim().toLowerCase() : '';
  const IconComponent = ICON_REGISTRY[token] ?? Box;
  const safeHex = normalizeSafeHexColor(iconBgColor);

  const boxClass = size === 'lg' ? 'w-12 h-12 rounded-xl' : 'w-11 h-11 rounded-xl';
  const iconSize = size === 'lg' ? 24 : 22;

  if (safeHex) {
    return (
      <div
        className={`${boxClass} flex items-center justify-center text-white shadow-sm flex-shrink-0 ring-1 ring-black/5 dark:ring-white/10`}
        style={{ backgroundColor: safeHex }}
        aria-hidden="true"
      >
        <IconComponent size={iconSize} strokeWidth={1.85} />
      </div>
    );
  }

  return (
    <div
      className={`${boxClass} bg-blue-50 dark:bg-blue-950/50 border border-blue-100/80 dark:border-blue-900/60 flex items-center justify-center text-blue-600 dark:text-blue-400 flex-shrink-0`}
      aria-hidden="true"
    >
      <IconComponent size={iconSize} strokeWidth={1.75} />
    </div>
  );
}
