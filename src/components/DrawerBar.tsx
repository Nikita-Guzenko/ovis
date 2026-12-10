/** The drawer's 10-cell block bar (NIK-707), shared by the project rows and the status rows (NIK-834). */
export function Bar({ percent }: { percent: number }) {
  // each block is its own 1ch cell: a fallback font with wider block glyphs cannot push the columns (seen 18 Nov 2026)
  // The filled layer clips the next cell too: each 1% changes the bar, not only each 10% (19 Nov 2026).
  return <span className="pd-bar" aria-hidden="true" data-percent={percent}>
    <span className="pd-on" style={{ width: `${percent}%` }}>{Array.from({ length: 10 }, (_, index) => <i key={index} />)}</span>
    <span className="pd-off">{Array.from({ length: 10 }, (_, index) => <i key={index}>░</i>)}</span>
  </span>;
}
