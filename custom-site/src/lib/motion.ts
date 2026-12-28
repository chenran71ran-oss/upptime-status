export const springs = {
  /** Tactile controls, segmented thumbs, dropdown popovers (~220ms) */
  control: {
    type: "spring" as const,
    stiffness: 520,
    damping: 39,
    mass: 0.8,
  },
  /** Card layout position reflows on filter/sort (~300ms) */
  layout: {
    type: "spring" as const,
    stiffness: 360,
    damping: 34,
    mass: 0.9,
  },
  /** Service detail expansion and modal sheets (~380ms) */
  detail: {
    type: "spring" as const,
    stiffness: 290,
    damping: 31,
    mass: 0.95,
  },
  /** Fast horizontal tooltip tracking across heartbeat bars (~120ms) */
  tooltip: {
    type: "spring" as const,
    stiffness: 560,
    damping: 42,
    mass: 0.65,
  },
};

export const transitions = {
  cardHover: { duration: 0.16, ease: [0.22, 1, 0.36, 1] as const },
  cardTap: { duration: 0.1, ease: [0.22, 1, 0.36, 1] as const },
  backdrop: { duration: 0.2, ease: [0.22, 1, 0.36, 1] as const },
};
