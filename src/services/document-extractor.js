const mammoth = require("mammoth");

const MAX_PDF_PAGES = 150;
const MAX_TEXT_CHARACTERS = 500000;

function cleanText(text) {
  return text
    .replace(/\u0000/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();
}

async function extractPdf(buffer) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");

  const task = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true
  });

  let pdf;

  try {
    pdf = await task.promise;

    if (pdf.numPages > MAX_PDF_PAGES) {
      throw new Error("PDF_PAGE_LIMIT_EXCEEDED");
    }

    const pages = [];
    let totalCharacters = 0;

    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();

      const text = cleanText(
        content.items.map(item =>
          typeof item.str === "string" ? item.str : ""
        ).join(" ")
      );

      totalCharacters += text.length;

      if (totalCharacters > MAX_TEXT_CHARACTERS) {
        throw new Error("DOCUMENT_TEXT_LIMIT_EXCEEDED");
      }

      if (text) {
        pages.push({
          pageNumber,
          text
        });
      }
    }

    return pages;
  } finally {
    await task.destroy();
  }
}

async function extractDocx(buffer) {
  const result = await mammoth.extractRawText({
    buffer
  });

  const text = cleanText(result.value || "");

  if (text.length > MAX_TEXT_CHARACTERS) {
    throw new Error("DOCUMENT_TEXT_LIMIT_EXCEEDED");
  }

  return text ? [{ pageNumber: null, text }] : [];
}

async function extractDocument(buffer, contentType) {
  let pages;

  if (contentType === "application/pdf") {
    pages = await extractPdf(buffer);

  } else if (
    contentType ===
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    pages = await extractDocx(buffer);

  } else {
    throw new Error("UNSUPPORTED_DOCUMENT_TYPE");
  }

  if (!pages.length) {
    throw new Error("NO_EXTRACTABLE_TEXT");
  }

  return pages;
}

module.exports = { extractDocument };
