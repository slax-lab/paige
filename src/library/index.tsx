import { useEffect, useState } from "react";
import type { OpenBook } from "../ui/types";
import { useText } from "../ui/text";
import { Find } from "./Find";
import { startImports } from "./imports";
import "./library.css";
import { Notes } from "./Notes";
import { Shelf } from "./Shelf";
import { texts } from "./text";

const views = ["shelf", "notes", "find"] as const;
type View = (typeof views)[number];

export function Library({ onOpen }: { onOpen: OpenBook }) {
  const text = useText(texts);
  const [view, setView] = useState<View>("shelf");
  // The search and its results stay when the user looks at the shelf in between.
  const [found, setFound] = useState(false);

  useEffect(startImports, []);
  useEffect(() => {
    const showShelf = () => setView("shelf");
    window.addEventListener("paige:open-files", showShelf);
    return () => window.removeEventListener("paige:open-files", showShelf);
  }, []);

  const show = (next: View) => {
    if (next === "find") setFound(true);
    setView(next);
  };

  return (
    <div className="library">
      <div className="library-views" role="group" aria-label={text.viewsLabel}>
        {views.map((name) => (
          <button type="button" key={name} aria-pressed={name === view} onClick={() => show(name)}>
            {text.views[name]}
          </button>
        ))}
      </div>
      {view === "shelf" && <Shelf onOpen={onOpen} onFind={() => show("find")} />}
      {view === "notes" && <Notes onOpen={onOpen} />}
      {found && (
        <div hidden={view !== "find"}>
          <Find onOpen={onOpen} />
        </div>
      )}
    </div>
  );
}
