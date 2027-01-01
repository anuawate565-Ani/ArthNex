"use client";

import { useEffect, useRef, useState } from "react";

interface AnimatedNumberProps {
  value: number;
  formatter: (n: number) => string;
  durationMs?: number;
  className?: string;
}

/**
 * Smoothly animates a numeric KPI toward `value` while preserving exact
 * final financial accuracy and respecting `prefers-reduced-motion`.
 */
export function AnimatedNumber({
  value,
  formatter,
  durationMs = 480,
  className = "",
}: AnimatedNumberProps) {
  const [displayValue, setDisplayValue] = useState<number>(value);
  const prevRef = useRef<number>(value);

  useEffect(() => {
    const startVal = prevRef.current;
    prevRef.current = value;

    if (!Number.isFinite(value) || startVal === value) {
      setDisplayValue(value);
      return;
    }

    if (
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      setDisplayValue(value);
      return;
    }

    let rafId = 0;
    const startTime = performance.now();

    const step = (now: number) => {
      const elapsed = now - startTime;
      const t = Math.min(1, elapsed / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      setDisplayValue(startVal + (value - startVal) * eased);
      if (t < 1) {
        rafId = requestAnimationFrame(step);
      } else {
        setDisplayValue(value);
      }
    };

    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [value, durationMs]);

  return <span className={`tabular-nums ${className}`}>{formatter(displayValue)}</span>;
}
