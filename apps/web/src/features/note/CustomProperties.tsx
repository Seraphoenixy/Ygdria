import { useState } from "react";
import { Plus, X } from "lucide-react";
import { propertyNameSchema, type CustomProperties as Properties } from "@ygdria/contracts";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";

export function CustomProperties({
  values,
  locale,
  onChange,
}: {
  values: Properties;
  locale: Locale;
  onChange?: (values: Properties) => void;
}) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState(false);
  const entries = Object.entries(values);
  if (!onChange && !entries.length) return null;

  function available(key: string) {
    const valid = propertyNameSchema.safeParse(key).success && !Object.hasOwn(values, key);
    setInvalid(!valid);
    return valid;
  }

  return (
    <section className="note-properties" aria-label={t(locale, "customProperties")}>
      <strong>{t(locale, "customProperties")}</strong>
      {entries.map(([key, text]) => (
        <div className="note-property" key={key}>
          {onChange ? (
            <>
              <input
                aria-label={t(locale, "propertyKey")}
                defaultValue={key}
                onBlur={(event) => {
                  const input = event.currentTarget;
                  const next = input.value.trim();
                  if (next === key || !available(next)) {
                    input.value = key;
                    return;
                  }
                  onChange(Object.fromEntries(entries.map(([k, v]) => [k === key ? next : k, v])));
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Enter") event.currentTarget.blur();
                  if (event.key === "Escape") event.currentTarget.value = key;
                }}
              />
              <input
                aria-label={key}
                value={text}
                onChange={(event) => onChange({ ...values, [key]: event.target.value })}
              />
              <button
                type="button"
                aria-label={t(locale, "removeProperty") + " " + key}
                onClick={() => onChange(Object.fromEntries(entries.filter(([k]) => k !== key)))}
              >
                <X size={15} />
              </button>
            </>
          ) : (
            <>
              <span>{key}</span>
              <span>{text}</span>
            </>
          )}
        </div>
      ))}
      {onChange && (
        <form
          className="note-property"
          onSubmit={(event) => {
            event.preventDefault();
            const key = name.trim();
            if (!available(key)) return;
            onChange({ ...values, [key]: value });
            setName("");
            setValue("");
          }}
        >
          <input
            aria-label={t(locale, "propertyKey")}
            placeholder={t(locale, "propertyKey")}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setInvalid(false);
            }}
          />
          <input
            aria-label={t(locale, "propertyValue")}
            placeholder={t(locale, "propertyValue")}
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
          <button
            type="submit"
            disabled={!name.trim()}
            aria-label={t(locale, "addProperty")}
            title={t(locale, "addProperty")}
          >
            <Plus size={16} />
          </button>
        </form>
      )}
      {invalid && (
        <p className="tag-editor-error" role="alert">
          {t(locale, "invalidPropertyName")}
        </p>
      )}
    </section>
  );
}
