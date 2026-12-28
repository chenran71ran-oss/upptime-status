import NumberFlow from "@number-flow/react";
import { useReducedMotion } from "motion/react";
import { useEffect, useRef } from "react";

interface MetricNumberProps {
  value: number | null | undefined;
  suffix?: string;
  prefix?: string;
  decimals?: number;
  className?: string;
  emptyText?: string;
}

/**
 * Rolling numeric indicator powered by NumberFlow:
 * - Never animates from 0 on initial mount.
 * - Rolls digits smoothly only when numeric values change.
 * - Respects system prefers-reduced-motion preference.
 * - Renders em-dash ("—") when value is null/missing (never fake 0 ms or 100%).
 */
export function MetricNumber({
  value,
  suffix,
  prefix,
  decimals = 0,
  className = "",
  emptyText = "—",
}: MetricNumberProps) {
  const prefersReducedMotion = useReducedMotion();
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
  }, []);

  if (value === null || value === undefined || !Number.isFinite(value)) {
    return <span className={`metric ${className}`}>{emptyText}</span>;
  }

  return (
    <NumberFlow
      value={value}
      prefix={prefix}
      suffix={suffix}
      animated={mountedRef.current && !prefersReducedMotion}
      respectMotionPreference
      className={`metric ${className}`}
      format={
        decimals > 0
          ? {
              minimumFractionDigits: decimals,
              maximumFractionDigits: decimals,
              useGrouping: false,
            }
          : { maximumFractionDigits: 0, useGrouping: false }
      }
    />
  );
}
