import { useTranslation } from "react-i18next";
import { Card } from "./Card";
import { FormField } from "./FormField";
import { Input } from "./Input";
import { Textarea } from "./Textarea";

export interface SeoCardProps {
  title?: string;
  baseUrl?: string;
  slug?: string;
  metaTitle?: string;
  onMetaTitleChange: (val: string) => void;
  metaDescription?: string;
  onMetaDescriptionChange: (val: string) => void;
  defaultTitlePlaceholder?: string;
  defaultDescriptionPlaceholder?: string;
  metaTitleLabel?: string;
  metaDescriptionLabel?: string;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  className?: string;
}

export function SeoCard({
  title,
  baseUrl = "https://coolmom.vn/collections/",
  slug = "",
  metaTitle = "",
  onMetaTitleChange,
  metaDescription = "",
  onMetaDescriptionChange,
  defaultTitlePlaceholder,
  defaultDescriptionPlaceholder,
  metaTitleLabel,
  metaDescriptionLabel,
  collapsible = true,
  defaultCollapsed = false,
  className,
}: SeoCardProps) {
  const { t } = useTranslation();

  const titleText = title ?? t("seo.title", "Search Engine Optimization");
  const metaTitleLabelText = metaTitleLabel ?? t("seo.metaTitleLabel", "Meta Title");
  const metaDescriptionLabelText = metaDescriptionLabel ?? t("seo.metaDescriptionLabel", "Meta Description");
  const titlePlaceholder = defaultTitlePlaceholder ?? t("seo.defaultTitlePlaceholder", "Meta Title...");
  const descPlaceholder = defaultDescriptionPlaceholder ?? t("seo.defaultDescPlaceholder", "Meta Description...");

  return (
    <Card title={titleText} collapsible={collapsible} defaultCollapsed={defaultCollapsed} className={className}>
      {/* Google Search Result Preview Box */}
      <div className="bg-gray-50 dark:bg-slate-800/60 p-4 rounded-xl border border-gray-200 dark:border-slate-700 space-y-1 font-sans">
        <div className="text-xs text-gray-500 dark:text-slate-400 flex items-center gap-1.5 truncate">
          <span>{baseUrl}</span>
          <span className="font-semibold text-gray-700 dark:text-slate-300">{slug || 'slug'}</span>
        </div>
        <div className="text-base font-medium text-blue-700 dark:text-blue-400 hover:underline cursor-pointer truncate">
          {metaTitle || titlePlaceholder}
        </div>
        <div className="text-xs text-gray-600 dark:text-slate-300 line-clamp-2 leading-relaxed">
          {metaDescription || descPlaceholder}
        </div>
      </div>

      <FormField label={metaTitleLabelText}>
        <Input
          value={metaTitle}
          onChange={(e) => onMetaTitleChange(e.target.value)}
          placeholder={titlePlaceholder}
          hint={`${metaTitle.length} / 70 ${t("seo.chars", "characters")}`}
          className="font-normal h-10 text-sm"
        />
      </FormField>

      <FormField label={metaDescriptionLabelText}>
        <Textarea
          value={metaDescription}
          onChange={(e) => onMetaDescriptionChange(e.target.value)}
          placeholder={descPlaceholder}
          hint={`${metaDescription.length} / 320 ${t("seo.chars", "characters")}`}
          className="min-h-[80px]"
        />
      </FormField>
    </Card>
  );
}
