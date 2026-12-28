import React, { useState } from 'react';

interface LazyDetailsProps extends Omit<React.ComponentPropsWithoutRef<'details'>, 'children'> {
  summary: React.ReactElement;
  /** Called only while open, so collapsed sections cost nothing to re-render. */
  children: () => React.ReactNode;
}

export function LazyDetails({ summary, children, open, ...rest }: LazyDetailsProps) {
  const [isOpen, setIsOpen] = useState(Boolean(open));
  return (
    <details
      {...rest}
      open={open}
      onToggle={(e) => {
        if (e.target === e.currentTarget) setIsOpen(e.currentTarget.open);
      }}
    >
      {summary}
      {isOpen && children()}
    </details>
  );
}
