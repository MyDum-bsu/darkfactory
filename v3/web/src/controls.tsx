import {
  CheckCircle2,
  Clock3,
  RefreshCw,
  CircleDot,
  AlertCircle,
} from "lucide-react";
import { label, tone } from "./model";
export function Switch({
  options,
  value,
  change,
}: {
  options: string[];
  value: string;
  change: (s: string) => void;
}) {
  return (
    <div className="switch">
      {options.map((v) => (
        <button
          type="button"
          key={v}
          aria-pressed={value === v}
          onClick={() => change(v)}
        >
          {v}
        </button>
      ))}
    </div>
  );
}
export function Status({ status }: { status: string }) {
  const color = tone(status),
    Icon =
      status === "rework"
        ? RefreshCw
        : color === "green"
          ? CheckCircle2
          : color === "amber"
            ? CircleDot
            : color === "red"
              ? AlertCircle
              : Clock3;
  return (
    <span className={"status " + color}>
      <Icon aria-hidden="true" />
      {label(status)}
    </span>
  );
}
