function splitText(pages, chunkSize = 1000, overlap = 150) {
  if (
    !Number.isInteger(chunkSize) ||
    !Number.isInteger(overlap) ||
    chunkSize < 100 ||
    overlap < 0 ||
    overlap >= chunkSize
  ) {
    throw new Error("INVALID_CHUNK_CONFIGURATION");
  }

  const chunks = [];

  for (const page of pages) {
    const text = page.text.replace(/\s+/g, " ").trim();
    if (!text) continue;

    let start = 0;

    while (start < text.length) {
      let end = Math.min(start + chunkSize, text.length);

      // Prefer ending on a word boundary.
      if (end < text.length) {
        const space = text.lastIndexOf(" ", end);
        if (space > start + Math.floor(chunkSize / 2)) {
          end = space;
        }
      }

      const content = text.slice(start, end).trim();

      if (content) {
        chunks.push({
          chunkIndex: chunks.length,
          pageNumber: page.pageNumber,
          text: content
        });
      }

      if (end >= text.length) break;

      start = Math.max(start + 1, end - overlap);
    }
  }

  return chunks;
}

module.exports = { splitText };
