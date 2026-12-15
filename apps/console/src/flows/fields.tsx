/** Form pieces shared by the settings of every step of the Flow editor. */
import { createContext, useContext, useEffect, useId, useState, type ReactNode } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { FLOW_LIMITS, type LocalizedText } from '@d-contact/flow-engine';
import { TextField } from '@d-contact/ui-react';

/** the key of the "none" choice in a select */
export const NONE = '__none__';

export function LocalizedFields({
  value,
  onChange,
  labels,
  multiline = true,
  maxLength = FLOW_LIMITS.textLength,
  warnMissingEnglish = true,
}: {
  value: LocalizedText | undefined;
  onChange: (value: LocalizedText) => void;
  labels: [string, string];
  multiline?: boolean;
  maxLength?: number;
  warnMissingEnglish?: boolean;
}) {
  const { t } = useTranslation('flows');
  const th = value?.th ?? '';
  const en = value?.en ?? '';
  return (
    <>
      <TextField
        label={labels[0]}
        value={th}
        multiline={multiline}
        maxLength={maxLength}
        onChange={(next) => onChange({ ...value, th: next })}
      />
      <TextField
        label={labels[1]}
        value={en}
        multiline={multiline}
        maxLength={maxLength}
        description={warnMissingEnglish && th && !en ? t('settings.missingLanguage') : undefined}
        onChange={(next) => onChange({ ...value, en: next })}
      />
    </>
  );
}

/** settings of a version that cannot be edited render as read-only fields, not as fields that ignore typing */
export const ReadOnly = createContext(false);

export function NumberField({
  label,
  value,
  onChange,
  min,
  max,
  description,
  isRequired = false,
}: {
  label: string;
  value: number | undefined;
  onChange: (value: number | undefined) => void;
  min: number;
  max: number;
  description?: string;
  /** an empty field is an error; the value stays as it was */
  isRequired?: boolean;
}) {
  const { t } = useTranslation('flows');
  const readOnly = useContext(ReadOnly);
  const [text, setText] = useState(value === undefined ? '' : String(value));
  const parsed = text.trim() === '' ? undefined : Number(text);
  // undo, redo and other settings change the value too
  useEffect(() => {
    setText((current) =>
      (current.trim() === '' ? undefined : Number(current)) === value
        ? current
        : value === undefined
          ? ''
          : String(value),
    );
  }, [value]);
  const invalid =
    parsed === undefined
      ? isRequired && !readOnly
      : !Number.isInteger(parsed) || parsed < min || parsed > max;
  return (
    <TextField
      label={label}
      value={text}
      inputMode="numeric"
      description={description}
      isReadOnly={readOnly}
      isInvalid={invalid}
      errorMessage={invalid ? t('settings.numberRange', { min, max }) : undefined}
      onChange={(next) => {
        setText(next);
        const number = next.trim() === '' ? undefined : Number(next);
        if (number === undefined || (Number.isInteger(number) && number >= min && number <= max))
          onChange(number);
      }}
    />
  );
}

export function Group({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="flow-group" aria-labelledby={id}>
      <h3 id={id}>{title}</h3>
      {children}
    </section>
  );
}

/** a port id not used by another option or a reserved exit */
export function nextPortId(used: readonly string[], base: string) {
  for (let index = used.length + 1; ; index++)
    if (!used.includes(`${base}${index}`)) return `${base}${index}`;
}
