/** One menu for both export formats. The value stays empty, so the same format can be picked twice in a row. */
export function ExportMenu({ disabled, onExport }: { disabled: boolean; onExport: (format: 'gedcom' | 'json') => void }) {
  return (
    <select
      aria-label="Export"
      value=""
      disabled={disabled}
      onChange={(e) => {
        const format = e.target.value
        if (format === 'gedcom' || format === 'json') onExport(format)
      }}
    >
      <option value="" disabled>
        Export…
      </option>
      <option value="gedcom">GEDCOM</option>
      <option value="json">JSON</option>
    </select>
  )
}
