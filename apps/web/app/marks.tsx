export function Brand() {
  return <svg width="31" height="32" viewBox="0 0 32 32" aria-hidden="true">
    {["#145bda", "#268aff", "#65b9ff"].map((fill, i) =>
      <path key={fill} fill={fill} transform={`translate(0 ${14 - i * 7})`}
        d="M14.5 1.6a3.6 3.6 0 0 1 3 0l13 6.1a1.45 1.45 0 0 1 0 2.6l-13 6.1a3.6 3.6 0 0 1-3 0l-13-6.1a1.45 1.45 0 0 1 0-2.6z"/>)}
  </svg>;
}

// Local artwork keeps catalog reads independent of publisher domains.
function mark(publisher: string) {
  switch (publisher) {
    case "meta-llama": return <path stroke="#0879fa" strokeWidth="3.6" fill="none"
      d="M16 16C12 9 10 7 8 7 4 7 1.8 15 1.8 20c0 3 1.6 5 4.1 5C12 25 17 7 23 7c4.2 0 7.1 7 7.1 13 0 3-1.5 5-4.4 5C22 25 20 22 16 16Z"/>;
    case "google": return <g fill="none" strokeWidth="5.6">
      <path stroke="#4285f4" d="M16 16h12c.4 4-1.3 7.6-4.5 10"/>
      <path stroke="#34a853" d="M25 25A12.5 12.5 0 0 1 5 22"/>
      <path stroke="#fbbc04" d="M5 22A12.5 12.5 0 0 1 5 10"/>
      <path stroke="#ea4335" d="M5 10A12.5 12.5 0 0 1 24.6 7"/>
    </g>;
    case "Qwen": return <g fill="#735bff">
      {[0,120,240].map(angle => <path key={angle} transform={`rotate(${angle} 16 16)`}
        d="M16 0l5.1 8.7H31l-5 8.6-2.2-3.8 1-1.6h-3.6l-2.8 4.8-1.9-3.4 1.8-3.1L16 6.4l-2 3.4h-3.7z"/>)}
    </g>;
    case "mistralai": return <g>
      <path fill="#252536" d="M1 4h6v5h5v5h6V9h5V4h6v24H18v-5h5v-9h-5v5h-6v-5H7v9h5v5H1z"/>
      <path fill="#ffcf00" d="M4 4h5v5H4zm21 0h5v5h-5z"/>
      <path fill="#ff9240" d="M4 9h10v5H4zm16 0h10v5H20z"/>
      <path fill="#fa573c" d="M4 14h5v9H4zm10 0h6v5h-6zm11 0h5v9h-5z"/>
      <path fill="#e72720" d="M4 23h10v5H4zm16 0h10v5H20z"/>
    </g>;
    case "deepseek-ai": return <path fill="#426ff7" fillRule="evenodd"
      d="M1 12Q6 5 15 14q6 6 10 0-5-1-5-7 5-1 6 3 1-6 6-6 0 7-4 9 0 6-4 9l3 4-6-2C9 30 1 20 1 12Zm4 1q6 11 13 8C13 20 10 13 5 13Zm6 0a1 1 0 1 0 2 0 1 1 0 1 0-2 0"/>
    case "LiquidAI": return <g fill="none" stroke="#191927" strokeWidth="2.4" strokeLinecap="round">
      {[0, 5, 10, 15].map(x => <path key={x} transform={`translate(${x} 0)`} d="M3 23C3 12 14 20 14 9"/>)}
    </g>;
  }
}

export function Publisher({ name }: { name: string }) {
  const glyph = mark(name);
  return <div className="avatar" aria-hidden="true">{glyph
    ? <svg width="26" height="26" viewBox="0 0 32 32">{glyph}</svg>
    : name.slice(0, 2).toUpperCase()}</div>;
}
