import { useEffect, useRef } from "react";

/**
 * Loads the next part of a list when the user comes near its end. Put it after the list.
 * Give it a new `key` for each part, so that it loads again if the end is still near.
 */
export function LoadMore({ onLoad }: { onLoad: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const latest = useRef(onLoad);
  useEffect(() => {
    latest.current = onLoad;
  });
  useEffect(() => {
    if (!box.current) return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some(({ isIntersecting }) => isIntersecting)) return;
      observer.disconnect();
      latest.current();
    });
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);
  return <div ref={box} className="load-more" aria-hidden="true" />;
}
