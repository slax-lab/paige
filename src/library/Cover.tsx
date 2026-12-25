import { useEffect, useRef, useState } from "react";
import { call } from "../api";
import { coverColor, hasVerticalTitle } from "./select";

/**
 * Shows the image, or a drawn cover if there is no image. The text next to the cover names the book.
 * `src` is never an outside address: use `OnlineCover` for those.
 */
export function Cover({ title, author, src }: { title: string; author: string; src?: string }) {
  const [failed, setFailed] = useState<string>();
  if (src && src !== failed) {
    return <img className="library-cover" src={src} alt="" loading="lazy" draggable={false} onError={() => setFailed(src)} />;
  }
  const vertical = hasVerticalTitle(title);
  return (
    <div className="library-cover library-cover-drawn" data-color={coverColor(title)} data-vertical={vertical} aria-hidden="true">
      <span className="library-cover-title" style={vertical && title.length > 6 ? { fontSize: "11cqw" } : undefined}>
        {title}
      </span>
      <span className="library-cover-author">{author}</span>
    </div>
  );
}

/** The last covers, so a way back does not ask the service again. */
const loaded = new Map<string, Promise<string>>();

function load(sourceId: string, url: string): Promise<string> {
  const key = `${sourceId} ${url}`;
  const known = loaded.get(key);
  if (known) return known;
  const image = call("sources.cover", { sourceId, url });
  loaded.set(key, image);
  image.catch(() => loaded.delete(key));
  if (loaded.size > 100) loaded.delete(loaded.keys().next().value ?? "");
  return image;
}

/** A cover from a catalog or a service. The core loads it, so the page needs no outside address. */
export function OnlineCover({ sourceId, url, ...book }: { sourceId: string; url?: string; title: string; author: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [src, setSrc] = useState<string>();

  useEffect(() => {
    if (!url || !box.current) return;
    let active = true;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        observer.disconnect();
        // Without an image, the drawn cover stays.
        load(sourceId, url).then(
          (image) => active && setSrc(image),
          () => {},
        );
      },
      { rootMargin: "300px" },
    );
    observer.observe(box.current);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [sourceId, url]);

  return (
    <div ref={box}>
      <Cover {...book} src={src} />
    </div>
  );
}
