import type { Highlight } from "../commands";
import { Mark } from "../ui/Mark";
import { useText } from "../ui/text";
import { texts } from "./text";

/** A highlight that has no conversation yet. */
export function HighlightItem(props: {
  highlight: Highlight;
  heading: string;
  /** Not set if the book is deleted. */
  onGoTo?: () => void;
  /** Not set in the conversation itself, and if the book is deleted. */
  onOpen?: () => void;
}) {
  const text = useText(texts);
  const { place, note } = props.highlight;
  return (
    <li
      className="learn-highlight"
      data-open={!!props.onOpen || undefined}
      onClick={(event) => {
        if ((event.target as Element).closest("button") || window.getSelection()?.toString()) return;
        props.onOpen?.();
      }}
    >
      <p className="learn-post-head small muted">{props.heading}</p>
      {props.onGoTo ? (
        <button type="button" className="learn-quote" title={text.goTo} onClick={props.onGoTo}>
          {place.quote}
        </button>
      ) : (
        <blockquote className="learn-quote">{place.quote}</blockquote>
      )}
      {note && (
        <p className="learn-post-note">
          <strong>{text.note}</strong> {note}
        </p>
      )}
      {props.onOpen && (
        <div className="learn-actions">
          <button type="button" className="plain learn-chat" onClick={props.onOpen}>
            <Mark name="chat" size={19} />
            {text.chat}
          </button>
        </div>
      )}
    </li>
  );
}
