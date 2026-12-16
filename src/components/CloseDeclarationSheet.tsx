import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Sparkle, WarningCircle } from "@phosphor-icons/react";
import { Sheet } from "./ui/Sheet";
import { Button } from "./ui/Button";
import { Label, TextArea } from "./ui/Field";
import { markDeclarationCompleted, type DeclarationDetail } from "../db/declarations";
import { AiNotConfiguredError, generateCloseNote } from "../db/declarationAi";
import { formatEUR } from "../lib/format";

interface CloseDeclarationSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  declaration: DeclarationDetail;
  onClosed: () => void;
}

/** Confirms closing (completing) a quarter, with an optional note — typed, or drafted by the
 * configured AI from the attached modelos, saved reviews and the quarter's data. Discrepancies
 * found while reviewing the modelo files are listed so the note can account for them. */
export function CloseDeclarationSheet({
  open,
  onOpenChange,
  declaration,
  onClosed,
}: CloseDeclarationSheetProps) {
  const { t } = useTranslation();
  const [note, setNote] = useState("");
  const [drafting, setDrafting] = useState(false);
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mismatches = declaration.reviews.flatMap((r) =>
    r.report
      .filter((row) => row.status === "mismatch" && row.key !== "period")
      .map((row) => ({ modelo: r.modelo, row })),
  );

  async function handleDraft() {
    setError(null);
    setDrafting(true);
    try {
      setNote(await generateCloseNote(declaration.id));
    } catch (e) {
      setError(
        e instanceof AiNotConfiguredError
          ? t("declarations.review.ai.notConfigured")
          : t("declarations.review.ai.error", { error: String(e) }),
      );
    } finally {
      setDrafting(false);
    }
  }

  async function handleClose() {
    setError(null);
    setClosing(true);
    try {
      await markDeclarationCompleted(declaration.id, note.trim() || null);
      onOpenChange(false);
      onClosed();
    } catch (e) {
      setError(String(e));
    } finally {
      setClosing(false);
    }
  }

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title={t("declarations.close.title", {
        quarter: declaration.quarter,
        year: declaration.year,
      })}
      maxWidthClassName="max-w-xl"
      dismissible={false}
    >
      <p className="text-[13px] text-ink-soft mt-0 mb-4">{t("declarations.close.description")}</p>

      {mismatches.length > 0 && (
        <div className="mb-4 rounded-card border border-border bg-surface-alt px-4 py-3">
          <div className="flex items-center gap-2 text-[13px] font-semibold text-warn mb-1.5">
            <WarningCircle size={15} weight="fill" />
            {t("declarations.close.mismatchesTitle")}
          </div>
          <ul className="m-0 pl-5 text-[13px] flex flex-col gap-0.5">
            {mismatches.map(({ modelo, row }) => (
              <li key={`${modelo}-${row.key}`}>
                {`Modelo ${modelo} · ${row.label}: `}
                <span className="font-mono">
                  {formatEUR(row.expected ?? 0)} /{" "}
                  {row.extracted !== null ? formatEUR(row.extracted) : "—"}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex items-end justify-between mb-1.5">
        <Label>{t("declarations.close.noteLabel")}</Label>
        <Button
          variant="secondary"
          onClick={() => void handleDraft()}
          disabled={drafting || closing}
        >
          <Sparkle size={14} weight="fill" className="inline -mt-0.5 mr-1.5 text-accent" />
          {drafting ? t("declarations.close.drafting") : t("declarations.close.draftWithAi")}
        </Button>
      </div>
      <TextArea
        rows={8}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder={t("declarations.close.notePlaceholder")}
        disabled={drafting}
        className="w-full"
      />
      {error && <p className="text-[12px] text-danger mt-1.5 mb-0">{error}</p>}

      <div className="flex gap-2.5 justify-end mt-5">
        <Button variant="secondary" onClick={() => onOpenChange(false)} disabled={closing}>
          {t("declarations.detail.cancel")}
        </Button>
        <Button onClick={() => void handleClose()} disabled={closing || drafting}>
          {closing ? t("declarations.detail.completing") : t("declarations.close.confirm")}
        </Button>
      </div>
    </Sheet>
  );
}
