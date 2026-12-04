import * as React from "react";
import { cn } from "../lib/utils";

export interface LayoutColumnsProps extends React.HTMLAttributes<HTMLDivElement> {
  children?: React.ReactNode;
  gap?: "sm" | "md" | "lg" | number | string;
  cols?: number;
}

export function LayoutColumns({
  children,
  gap = "md",
  cols,
  className,
  style,
  ...props
}: LayoutColumnsProps) {
  const gapClass = gap === "sm" ? "gap-4" : gap === "lg" ? "gap-8" : "gap-6";

  return (
    <div
      className={cn(
        "flex flex-col md:flex-row w-full items-start",
        gapClass,
        className
      )}
      style={style}
      {...props}
    >
      {children}
    </div>
  );
}

export interface LayoutColumnProps extends React.HTMLAttributes<HTMLDivElement> {
  children?: React.ReactNode;
  span?: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | "main" | "sidebar";
  width?: string;
}

export function LayoutColumn({
  children,
  span = "main",
  width,
  className,
  style,
  ...props
}: LayoutColumnProps) {
  let widthClass = "w-full md:w-[calc(66.666%-0.75rem)]";

  if (width) {
    if (width === "2/3") {
      widthClass = "w-full md:w-[calc(66.666%-0.75rem)]";
    } else if (width === "1/3") {
      widthClass = "w-full md:w-[calc(33.333%-0.75rem)]";
    } else if (width === "1/2" || width === "50%") {
      widthClass = "w-full md:w-[calc(50%-0.75rem)]";
    } else if (width === "1/4" || width === "25%") {
      widthClass = "w-full md:w-[calc(25%-0.75rem)]";
    } else if (width === "3/4" || width === "75%") {
      widthClass = "w-full md:w-[calc(75%-0.75rem)]";
    }
  } else if (span !== undefined) {
    if (span === "main" || span === 8) {
      widthClass = "w-full md:w-[calc(66.666%-0.75rem)]";
    } else if (span === "sidebar" || span === 4) {
      widthClass = "w-full md:w-[calc(33.333%-0.75rem)]";
    } else if (span === 6) {
      widthClass = "w-full md:w-[calc(50%-0.75rem)]";
    } else if (span === 3) {
      widthClass = "w-full md:w-[calc(25%-0.75rem)]";
    } else if (span === 9) {
      widthClass = "w-full md:w-[calc(75%-0.75rem)]";
    } else if (span === 12) {
      widthClass = "w-full";
    }
  }

  return (
    <div
      className={cn("shrink-0 space-y-6", widthClass, className)}
      style={style}
      {...props}
    >
      {children}
    </div>
  );
}

export const Columns = LayoutColumns;
export const Column = LayoutColumn;
export type ColumnsProps = LayoutColumnsProps;
export type ColumnProps = LayoutColumnProps;
