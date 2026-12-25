import type { Ref } from "react";
import { Search } from "lucide-react";

export function TreeFilter({
  inputRef,
  value,
  onChange,
  placeholder,
  label,
}: {
  inputRef?: Ref<HTMLInputElement>;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label: string;
}) {
  return (
    <div className="tree-search">
      <Search size={18} />
      <input
        ref={inputRef}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={label}
      />
    </div>
  );
}
