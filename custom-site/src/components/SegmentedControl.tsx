import { motion } from "motion/react";
import { springs } from "../lib/motion";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  count?: number;
  alertCount?: number;
}

interface SegmentedControlProps<T extends string> {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (next: T) => void;
  layoutId: string;
  ariaLabel: string;
  size?: "sm" | "md";
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  layoutId,
  ariaLabel,
  size = "md",
}: SegmentedControlProps<T>) {
  return (
    <div
      className={`seg-control ${size === "sm" ? "is-sm" : ""}`}
      role="radiogroup"
      aria-label={ariaLabel}
    >
      {options.map((opt) => {
        const isActive = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={isActive}
            className={`seg-option ${isActive ? "is-active" : ""}`}
            onClick={() => onChange(opt.value)}
          >
            {isActive && (
              <motion.span
                layoutId={layoutId}
                className="seg-thumb"
                transition={springs.control}
              />
            )}
            <span>{opt.label}</span>
            {typeof opt.count === "number" && (
              <span className="seg-count">{opt.count}</span>
            )}
            {typeof opt.alertCount === "number" && opt.alertCount > 0 && (
              <span className="seg-alert-badge">{opt.alertCount}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
