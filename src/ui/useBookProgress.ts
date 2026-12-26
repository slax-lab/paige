import { useEffect, useState } from "react";
import { call, on } from "../api";
import type { BookProgress } from "../commands";

/** The progress of the books that come from other devices. */
export function useBookProgress() {
  const [progress, setProgress] = useState<BookProgress>();
  useEffect(() => {
    let isOld = false;
    const stop = on("sync.progress", (next) => {
      isOld = true;
      setProgress(next);
    });
    // An event can come before this answer, and then it is newer.
    call("sync.progress").then(
      (first) => {
        if (!isOld) setProgress(first);
      },
      () => {},
    );
    return () => {
      isOld = true;
      stop();
    };
  }, []);
  return progress;
}

export const percentOf = ({ done, size }: { done: number; size: number }) => (size > 0 ? Math.floor((done / size) * 100) : 0);
