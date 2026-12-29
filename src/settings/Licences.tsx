import { useState } from "react";
import type data from "virtual:licences";
import { Mark } from "../ui/Mark";
import { useText } from "../ui/text";
import { texts } from "./text";

type Data = typeof data;

/** All parts of the app with their full licence texts. They are large, so they load when the user opens the list. */
export function Licences() {
  const text = useText(texts);
  const [data, setData] = useState<Data>();
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    import("virtual:licences").then(
      (module) => setData(module.default),
      () => setFailed(true),
    );
  };
  return (
    <details className="settings-licence-list" onToggle={(event) => event.currentTarget.open && !data && load()}>
      <summary className="row">
        <span className="row-text">{text.licences}</span>
        <span className="row-next">
          <Mark name="next" size={16} />
        </span>
      </summary>
      {failed ? (
        <p className="error" role="alert">
          {text.licencesFailed}
        </p>
      ) : !data ? (
        <p className="muted" role="status">
          {text.loading}
        </p>
      ) : (
        <>
          <p className="small muted">{text.licencesNote}</p>
          <ul className="settings-licences small">
            {data.parts.map((part) => (
              <Part key={`${part.name} ${part.version}`} part={part} texts={data.texts} />
            ))}
          </ul>
        </>
      )}
    </details>
  );
}

function Part({ part, texts }: { part: Data["parts"][number]; texts: string[] }) {
  const [open, setOpen] = useState(false);
  return (
    <li>
      <details
        onToggle={(event) => {
          event.stopPropagation();
          setOpen(event.currentTarget.open);
        }}
      >
        <summary>
          <strong>{part.name}</strong> <span className="muted">{`${part.version} ${part.licence}`}</span>
        </summary>
        {open && (
          <>
            <p className="settings-source muted">{part.source}</p>
            {part.texts.map((index) => (
              <pre key={index}>{texts[index]}</pre>
            ))}
          </>
        )}
      </details>
    </li>
  );
}
