import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Select } from "./ui/Field";
import { SegmentedControl } from "./ui/SegmentedControl";
import { monthRange, quarterRange, yearRange, type Period } from "../lib/dateRange";

export type Kind = "month" | "quarter" | "year";
type Quarter = 1 | 2 | 3 | 4;

interface PeriodSelectorProps {
  onChange: (period: Period, kind: Kind) => void;
  defaultKind?: Kind;
  /** Start on this quarter ("YYYY-QN") instead of the current one. Remount (via `key`) to apply. */
  initialQuarterKey?: string;
}

const now = new Date();
const defaultYear = now.getFullYear();
const defaultMonth = now.getMonth() + 1;
const defaultQuarter = (Math.floor((defaultMonth - 1) / 3) + 1) as Quarter;

const monthOptions: { year: number; month: number }[] = [];
for (let i = 0; i < 24; i++) {
  const monthIndex = defaultYear * 12 + (defaultMonth - 1) - i;
  monthOptions.push({ year: Math.floor(monthIndex / 12), month: (monthIndex % 12) + 1 });
}

const quarterOptions: { year: number; quarter: Quarter }[] = [];
for (let y = defaultYear; y >= defaultYear - 2; y--) {
  for (let q = 4; q >= 1; q--) {
    quarterOptions.push({ year: y, quarter: q as Quarter });
  }
}

const yearOptions: number[] = [];
for (let y = defaultYear; y >= defaultYear - 4; y--) {
  yearOptions.push(y);
}

function computePeriod(kind: Kind, year: number, month: number, quarter: Quarter): Period {
  if (kind === "month") return monthRange(year, month);
  if (kind === "quarter") return quarterRange(year, quarter);
  return yearRange(year);
}

export function PeriodSelector({
  onChange,
  defaultKind = "month",
  initialQuarterKey,
}: PeriodSelectorProps) {
  const { t } = useTranslation();
  const monthNames = t("periodSelector.months", { returnObjects: true }) as string[];
  const [initYear, initQuarter] = initialQuarterKey
    ? (initialQuarterKey.split("-Q").map(Number) as [number, Quarter])
    : [defaultYear, defaultQuarter];
  const [kind, setKind] = useState<Kind>(initialQuarterKey ? "quarter" : defaultKind);
  const [year, setYear] = useState(initYear);
  const [month, setMonth] = useState(initialQuarterKey ? (initQuarter - 1) * 3 + 1 : defaultMonth);
  const [quarter, setQuarter] = useState<Quarter>(initQuarter);
  // The fixed list only covers the last 3 years; keep an older/future initial quarter selectable.
  const quarters = quarterOptions.some((o) => o.year === initYear && o.quarter === initQuarter)
    ? quarterOptions
    : [{ year: initYear, quarter: initQuarter }, ...quarterOptions];

  return (
    <div className="flex items-center gap-2.5">
      <SegmentedControl
        value={kind}
        onChange={(next: Kind) => {
          setKind(next);
          onChange(computePeriod(next, year, month, quarter), next);
        }}
        options={[
          { value: "month", label: t("periodSelector.month") },
          { value: "quarter", label: t("periodSelector.quarter") },
          { value: "year", label: t("periodSelector.year") },
        ]}
      />

      <div className="w-36">
        {kind === "month" && (
          <Select
            value={`${year}-${month}`}
            onChange={(e) => {
              const [y, m] = e.target.value.split("-").map(Number);
              setYear(y);
              setMonth(m);
              onChange(computePeriod(kind, y, m, quarter), kind);
            }}
          >
            {monthOptions.map(({ year: y, month: m }) => (
              <option key={`${y}-${m}`} value={`${y}-${m}`}>
                {monthNames[m - 1]} {y}
              </option>
            ))}
          </Select>
        )}

        {kind === "quarter" && (
          <Select
            value={`${year}-${quarter}`}
            onChange={(e) => {
              const [y, q] = e.target.value.split("-").map(Number) as [number, Quarter];
              setYear(y);
              setQuarter(q);
              onChange(computePeriod(kind, y, month, q), kind);
            }}
          >
            {quarters.map(({ year: y, quarter: q }) => (
              <option key={`${y}-${q}`} value={`${y}-${q}`}>
                Q{q} {y}
              </option>
            ))}
          </Select>
        )}

        {kind === "year" && (
          <Select
            value={year}
            onChange={(e) => {
              const y = Number(e.target.value);
              setYear(y);
              onChange(computePeriod(kind, y, month, quarter), kind);
            }}
          >
            {yearOptions.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </Select>
        )}
      </div>
    </div>
  );
}
