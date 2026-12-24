import {
  CAMPAIGN_EMAIL_LIMITS,
  type CampaignEmailLayout,
  campaignEmailLayoutText,
} from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Radio } from "~/components/ui/checkbox";
import { TextField } from "~/components/ui/field";
import { SelectField, TextAreaField } from "~/components/ui/select-field";
import { preparePrivatePhoto } from "~/features/admin/clients/prepare-photo";
import { useI18n } from "~/i18n/react";
import { salonQuery } from "~/lib/queries";

type Block = CampaignEmailLayout["blocks"][number];
type HeaderImage = NonNullable<CampaignEmailLayout["headerImage"]>;
const blockKinds = ["paragraph", "heading", "booking"] as const;
const emphases = ["none", "strong", "italic"] as const;

function newBlock(kind: Block["kind"]): Block {
  if (kind === "booking") return { kind, label: "" };
  if (kind === "heading") return { kind, text: "" };
  return { kind, text: "", emphasis: "none" };
}

export function CampaignEmailEditor({
  body,
  layout,
  onBodyChange,
  onLayoutChange,
  onHeaderImageChange,
  onImagePreparing,
  invalid,
  bodyError,
}: {
  body: string;
  layout: CampaignEmailLayout | null | undefined;
  onBodyChange: (body: string) => void;
  onLayoutChange: (layout: CampaignEmailLayout | null, body: string) => void;
  onHeaderImageChange: (image: HeaderImage | null) => void;
  onImagePreparing: (preparing: boolean) => void;
  invalid: boolean;
  bodyError?: string;
}) {
  const { t } = useI18n();
  const bodyField = useRef<HTMLTextAreaElement>(null);
  const formatName = useId();
  const nextId = useRef(layout?.blocks.length ?? 0);
  const [keys, setKeys] = useState(() => layout?.blocks.map((_, index) => index) ?? []);
  const error = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (invalid) error.current?.focus();
  }, [invalid]);

  const setFormat = (formatted: boolean) => {
    if (!formatted) {
      if (layout) onLayoutChange(null, campaignEmailLayoutText(layout));
      return;
    }
    if (layout) return;
    const next: CampaignEmailLayout = {
      heading: "",
      preheader: "",
      blocks: [{ kind: "paragraph", text: body, emphasis: "none" }],
    };
    setKeys(next.blocks.map(() => nextId.current++));
    onLayoutChange(next, body);
  };
  const showLayoutLimit =
    !!layout && campaignEmailLayoutText(layout).length > CAMPAIGN_EMAIL_LIMITS.body;

  return (
    <fieldset className="space-y-3">
      <legend className="text-sm font-medium">{t("marketing.emailFormat")}</legend>
      <div className="flex flex-wrap gap-x-5">
        {[false, true].map((formatted) => (
          <label key={String(formatted)} className="flex min-h-12 items-center gap-2 text-sm">
            <Radio
              name={formatName}
              checked={Boolean(layout) === formatted}
              onChange={() => setFormat(formatted)}
            />
            {t(formatted ? "marketing.formattedEmail" : "marketing.plainEmail")}
          </label>
        ))}
      </div>
      {!layout ? (
        <div className="space-y-2">
          <TextAreaField
            ref={bodyField}
            label={t("marketing.emailBody")}
            name="emailBody"
            value={body}
            rows={7}
            maxLength={CAMPAIGN_EMAIL_LIMITS.body}
            onChange={(event) => onBodyChange(event.target.value)}
            error={bodyError}
          />
          <VariableButtons
            onInsert={(variable) => insertVariable(bodyField.current, body, variable, onBodyChange)}
          />
        </div>
      ) : (
        <div className="space-y-4">
          <TextField
            label={t("marketing.emailHeading")}
            name="emailHeading"
            value={layout.heading}
            maxLength={CAMPAIGN_EMAIL_LIMITS.heading}
            onChange={(event) => onLayoutChange({ ...layout, heading: event.target.value }, body)}
          />
          <TextField
            label={t("marketing.emailPreheader")}
            name="emailPreheader"
            value={layout.preheader}
            maxLength={CAMPAIGN_EMAIL_LIMITS.preheader}
            onChange={(event) => onLayoutChange({ ...layout, preheader: event.target.value }, body)}
          />
          <CampaignHeaderImage
            image={layout.headerImage}
            invalid={invalid}
            onChange={onHeaderImageChange}
            onPreparing={onImagePreparing}
          />
          <ol className="space-y-3">
            {layout.blocks.map((block, index) => {
              const replace = (value: Block) => {
                onLayoutChange(
                  {
                    ...layout,
                    blocks: layout.blocks.map((item, i) => (i === index ? value : item)),
                  },
                  body,
                );
              };
              const move = (to: number) => {
                const blocks = [...layout.blocks];
                const order = [...keys];
                const target = blocks[to];
                const sourceId = order[index];
                const targetId = order[to];
                if (!target || sourceId === undefined || targetId === undefined) return;
                [blocks[index], blocks[to]] = [target, block];
                [order[index], order[to]] = [targetId, sourceId];
                setKeys(order);
                onLayoutChange({ ...layout, blocks }, body);
              };
              const value = block.kind === "booking" ? block.label : block.text;
              const label = t(`marketing.emailBlock.${block.kind}`);
              const inputError = invalid
                ? !value.trim()
                  ? t("marketing.emailBlockRequired")
                  : block.kind === "paragraph" &&
                      value.split("\n").length > CAMPAIGN_EMAIL_LIMITS.paragraphLines
                    ? t("marketing.emailParagraphLines")
                    : undefined
                : undefined;
              return (
                <li key={keys[index]} className="space-y-3 rounded-xl border border-line p-3">
                  {block.kind === "paragraph" ? (
                    <>
                      <TextAreaField
                        label={label}
                        name={`block-${index}`}
                        value={value}
                        maxLength={CAMPAIGN_EMAIL_LIMITS.body}
                        error={inputError}
                        onChange={(event) => replace({ ...block, text: event.target.value })}
                      />
                      <SelectField
                        label={t("marketing.emailEmphasis")}
                        name={`emphasis-${index}`}
                        value={block.emphasis}
                        options={emphases.map((item) => ({
                          value: item,
                          label: t(`marketing.emailEmphasis.${item}`),
                        }))}
                        onChange={(value) => {
                          const emphasis = emphases.find((item) => item === value);
                          if (emphasis) replace({ ...block, emphasis });
                        }}
                      />
                    </>
                  ) : (
                    <TextField
                      label={label}
                      name={`block-${index}`}
                      value={value}
                      maxLength={
                        block.kind === "booking"
                          ? CAMPAIGN_EMAIL_LIMITS.bookingLabel
                          : CAMPAIGN_EMAIL_LIMITS.heading
                      }
                      error={inputError}
                      onChange={(event) =>
                        replace(
                          block.kind === "booking"
                            ? { ...block, label: event.target.value }
                            : { ...block, text: event.target.value },
                        )
                      }
                    />
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={index === 0}
                      onClick={() => move(index - 1)}
                    >
                      {t("marketing.blockUp")}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={index === layout.blocks.length - 1}
                      onClick={() => move(index + 1)}
                    >
                      {t("marketing.blockDown")}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={layout.blocks.length === 1}
                      onClick={() => {
                        setKeys(keys.filter((_, i) => i !== index));
                        onLayoutChange(
                          { ...layout, blocks: layout.blocks.filter((_, i) => i !== index) },
                          body,
                        );
                      }}
                    >
                      {t("marketing.blockRemove")}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ol>
          <div className="flex flex-wrap gap-2">
            {blockKinds.map((kind) => (
              <Button
                key={kind}
                type="button"
                variant="secondary"
                disabled={layout.blocks.length >= CAMPAIGN_EMAIL_LIMITS.blocks}
                onClick={() => {
                  setKeys([...keys, nextId.current++]);
                  onLayoutChange({ ...layout, blocks: [...layout.blocks, newBlock(kind)] }, body);
                }}
              >
                {t(`marketing.emailAdd.${kind}`)}
              </Button>
            ))}
          </div>
          {invalid && (
            <p ref={error} role="alert" tabIndex={-1} className="text-sm text-danger-fg">
              {t(showLayoutLimit ? "marketing.emailLayoutLimit" : "marketing.emailLayoutInvalid")}
            </p>
          )}
        </div>
      )}
    </fieldset>
  );
}

/** Variables a campaign text can use, in the order the insert buttons show them. */
export const CAMPAIGN_VARIABLES = ["first_name", "salon_name", "booking_url"] as const;
export type CampaignVariable = (typeof CAMPAIGN_VARIABLES)[number];

/**
 * Replaces the variables with the salon's own name and booking link, and a sample first name,
 * so the preview reads like the message a client receives.
 */
export function usePreviewText() {
  const { t } = useI18n();
  const salon = useQuery({ ...salonQuery, retry: false });
  const salonName = salon.data?.name ?? t("marketing.previewSalon");
  const bookingUrl = typeof window === "undefined" ? "/book" : `${window.location.origin}/book`;
  const firstName = t("marketing.previewFirstName");
  return useCallback(
    (value: string) =>
      value
        .replaceAll("{{first_name}}", firstName)
        .replaceAll("{{salon_name}}", salonName)
        .replaceAll("{{booking_url}}", bookingUrl),
    [firstName, salonName, bookingUrl],
  );
}

/** Inserts `{{variable}}` at the caret of a text field and keeps the caret after it. */
export function insertVariable(
  field: HTMLInputElement | HTMLTextAreaElement | null,
  value: string,
  variable: CampaignVariable,
  onChange: (value: string) => void,
) {
  const token = `{{${variable}}}`;
  const start = field?.selectionStart ?? value.length;
  const end = field?.selectionEnd ?? value.length;
  onChange(`${value.slice(0, start)}${token}${value.slice(end)}`);
  requestAnimationFrame(() => {
    if (!field) return;
    field.focus();
    field.setSelectionRange(start + token.length, start + token.length);
  });
}

/** "Insert variable" chips under a message field. */
export function VariableButtons({ onInsert }: { onInsert: (variable: CampaignVariable) => void }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs text-muted">{t("marketing.insertVariable")}</span>
      {CAMPAIGN_VARIABLES.map((variable) => (
        <Button key={variable} type="button" variant="secondary" onClick={() => onInsert(variable)}>
          {t(`marketing.variable.${variable}`)}
        </Button>
      ))}
    </div>
  );
}

const GSM_7 =
  /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/;

/** Characters and segments an SMS uses: 160/153 for GSM-7, 70/67 with any other character. */
export function smsSegments(text: string) {
  const gsm = GSM_7.test(text);
  const extended = gsm ? (text.match(/[\^{}\\[~\]|€]/g)?.length ?? 0) : 0;
  const length = gsm ? text.length + extended : [...text].length;
  const single = gsm ? 160 : 70;
  const multi = gsm ? 153 : 67;
  return { length, segments: length === 0 ? 0 : length <= single ? 1 : Math.ceil(length / multi) };
}

function CampaignHeaderImage({
  image,
  invalid,
  onChange,
  onPreparing,
}: {
  image?: HeaderImage | null;
  invalid: boolean;
  onChange: (value: HeaderImage | null) => void;
  onPreparing: (working: boolean) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const selection = useRef<AbortController | null>(null);
  const [working, setWorking] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(
    () => () => {
      selection.current?.abort();
      onPreparing(false);
    },
    [onPreparing],
  );

  async function load(file: File) {
    const current = new AbortController();
    selection.current?.abort();
    selection.current = current;
    setWorking(true);
    onPreparing(true);
    setFailed(false);
    try {
      const imageBase64 = await preparePrivatePhoto(file, {
        maxPixels: 32_000_000,
        maxDimension: 16_384,
      });
      if (!current.signal.aborted) onChange({ imageBase64, alt: image?.alt ?? "" });
    } catch {
      if (!current.signal.aborted) setFailed(true);
    } finally {
      if (!current.signal.aborted) {
        setWorking(false);
        onPreparing(false);
      }
    }
  }

  return (
    <div className="space-y-2">
      <span id={`${id}-title`} className="block text-sm font-medium">
        {t("marketing.emailHeaderImage")}
      </span>
      <input
        id={id}
        type="file"
        className="peer sr-only"
        accept="image/jpeg,image/png,image/webp"
        aria-labelledby={`${id}-title ${id}-button`}
        aria-describedby={`${id}-help`}
        disabled={working}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void load(file);
        }}
      />
      <label
        id={`${id}-button`}
        htmlFor={id}
        className="inline-flex min-h-11 cursor-pointer items-center rounded-md border border-line bg-surface px-3 text-sm font-medium hover:bg-sunken peer-focus-visible:ring-2 peer-focus-visible:ring-offset-2 peer-disabled:pointer-events-none peer-disabled:opacity-50"
      >
        {t(image ? "marketing.emailImageReplace" : "marketing.emailImageChoose")}
      </label>
      <p id={`${id}-help`} aria-live="polite" className="text-sm text-muted">
        {t(working ? "marketing.emailImagePreparing" : "marketing.emailImageHelp")}
      </p>
      {failed && (
        <p role="alert" className="text-sm text-danger-fg">
          {t("marketing.emailImageInvalid")}
        </p>
      )}
      {image && (
        <>
          <TextField
            label={t("marketing.emailImageAlt")}
            value={image.alt}
            maxLength={CAMPAIGN_EMAIL_LIMITS.imageAlt}
            disabled={working}
            onChange={(event) => onChange({ ...image, alt: event.target.value })}
            error={invalid && !image.alt.trim() ? t("marketing.emailImageAltRequired") : undefined}
          />
          <Button
            variant="secondary"
            type="button"
            disabled={working}
            onClick={() => onChange(null)}
          >
            {t("marketing.emailImageRemove")}
          </Button>
        </>
      )}
    </div>
  );
}

export function CampaignEmailPreview({
  body,
  layout,
}: {
  body: string;
  layout?: CampaignEmailLayout | null;
}) {
  const previewText = usePreviewText();
  if (!layout) return <p className="mt-3 whitespace-pre-wrap break-words">{previewText(body)}</p>;
  return (
    <div className="mt-3 space-y-3 break-words">
      {layout.preheader && <p className="text-sm text-muted">{previewText(layout.preheader)}</p>}
      {layout.headerImage && (
        <div className="grid aspect-video max-w-lg place-items-center overflow-hidden rounded-md bg-sunken">
          <img
            className="size-full min-h-0 object-contain"
            src={`data:image/jpeg;base64,${layout.headerImage.imageBase64}`}
            alt={layout.headerImage.alt}
          />
        </div>
      )}
      {layout.heading && <h4 className="text-xl font-semibold">{previewText(layout.heading)}</h4>}
      {layout.blocks.map((block, index) => (
        // This static preview has no state or focusable controls.
        <div key={index}>
          {block.kind === "heading" ? (
            <h5 className="font-semibold">{previewText(block.text)}</h5>
          ) : block.kind === "booking" ? (
            <span className="inline-block rounded-md border border-line-strong bg-surface px-4 py-2 font-medium">
              {previewText(block.label)}
            </span>
          ) : (
            <p className="whitespace-pre-wrap">
              {block.emphasis === "strong" ? (
                <strong>{previewText(block.text)}</strong>
              ) : block.emphasis === "italic" ? (
                <em>{previewText(block.text)}</em>
              ) : (
                previewText(block.text)
              )}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}

export function SavedCampaignEmailPreview({
  subject,
  layout,
}: {
  subject: string;
  layout: CampaignEmailLayout;
}) {
  const { t } = useI18n();
  const previewText = usePreviewText();
  return (
    <details className="rounded-xl border border-line bg-sunken px-4">
      <summary className="cursor-pointer py-3 text-sm font-medium">
        {t("marketing.preview")}
      </summary>
      <div className="pb-4">
        <strong className="block break-words">{previewText(subject)}</strong>
        <CampaignEmailPreview body="" layout={layout} />
      </div>
    </details>
  );
}
