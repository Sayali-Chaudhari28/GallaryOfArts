"use client";

import { Search } from "lucide-react";

type AdminSearchProps = {
  id: string;
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
  showLabel?: boolean;
};

export function AdminSearch({
  id,
  label,
  placeholder,
  value,
  onChange,
  className = "",
  showLabel = false,
}: AdminSearchProps) {
  return (
    <div role="search" className={`w-full ${className}`}>
      <label
        htmlFor={id}
        className={showLabel ? "mb-2 block text-sm font-medium text-ink" : "sr-only"}
      >
        {label}
      </label>
      <div className="flex items-center rounded-xl border border-gallery-border bg-soft-cream transition focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/10">
        <input
          id={id}
          type="search"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          className="min-w-0 w-full bg-transparent py-3 pl-4 pr-3 text-sm text-ink outline-none placeholder:text-muted/70"
        />
        <Search aria-hidden="true" size={18} className="mr-3 shrink-0 text-muted" />
      </div>
    </div>
  );
}
