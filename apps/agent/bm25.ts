/** One term's BM25 contribution within the current, authorized set of documents. */
export function bm25Term(tf: number, df: number, count: number, length: number, average: number) {
  if (!tf || !df || !count) return 0;
  const k1 = 1.2,
    b = 0.75;
  const idf = Math.log1p((count - df + 0.5) / (df + 0.5));
  return (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * length) / (average || 1)));
}
