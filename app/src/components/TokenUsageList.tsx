import { formatUsd } from "../provider";
import { modelLabel, stepLabel, tokensCell, type TokenUsageRow } from "../token-usage";

/**
 * One entry per step and model: the counts the providers reported, and what
 * the spend guard charged. A call whose reply stated no usage (the local
 * embeddings) shows its call count and "Not reported" for tokens, never a zero.
 */
export function TokenUsageList({ rows, label }: { rows: TokenUsageRow[]; label: string }) {
  return (
    <ul className="token-usage-list" aria-label={label}>
      {rows.map((row) => (
        <li key={`${row.step}|${row.provider}|${row.model}`} className="token-usage-row">
          <p className="token-usage-title">
            <strong>{stepLabel(row.step)}</strong> <span className="form-hint">{modelLabel(row)}</span>
          </p>
          <dl className="reading-details-facts">
            <Fact label="Calls" value={String(row.calls)} />
            <Fact label="Input" value={tokensCell(row, row.input_tokens)} />
            {row.cached_input_tokens > 0 ? <Fact label="Cached input" value={row.cached_input_tokens.toLocaleString("en-US")} /> : null}
            {row.cache_write_tokens > 0 ? <Fact label="Cache write" value={row.cache_write_tokens.toLocaleString("en-US")} /> : null}
            <Fact label="Output" value={tokensCell(row, row.output_tokens)} />
            {row.reasoning_tokens > 0 ? <Fact label="Reasoning" value={row.reasoning_tokens.toLocaleString("en-US")} /> : null}
            <Fact label="Charged" value={formatUsd(row.charged_microdollars)} />
          </dl>
        </li>
      ))}
    </ul>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="reading-details-fact">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}
