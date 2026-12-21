import { GST_LEGACY_RATES_BP, GST_RATE_OPTIONS_BP, formatRate } from '@inv/shared';
import { Select } from './ui';

/**
 * One GST rate list for the whole app, ascending: 0, 0.25, 3, 5, 18, 40 % (GST 2.0, from 22 Sep 2025),
 * with the legacy 12 % and 28 % in a separate "Older rates" group.
 */
export function GstRateSelect(props: Omit<React.ComponentProps<typeof Select>, 'children'>) {
  return (
    <Select {...props}>
      {GST_RATE_OPTIONS_BP.map((r) => (
        <option key={r} value={r}>
          {formatRate(r)}
        </option>
      ))}
      <optgroup label="Older rates">
        {GST_LEGACY_RATES_BP.map((r) => (
          <option key={r} value={r}>
            {formatRate(r)}
          </option>
        ))}
      </optgroup>
    </Select>
  );
}
