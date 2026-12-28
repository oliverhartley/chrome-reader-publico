import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

export async function generateSamplePdf(): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const pageWidth = 612;
  const pageHeight = 792;
  const dark = rgb(0.1, 0.1, 0.1);
  const muted = rgb(0.4, 0.4, 0.4);

  // Page 1: Full-width H1/H2, 2-column body band, post-column full-width band, margin header/footer
  const p1 = pdfDoc.addPage([pageWidth, pageHeight]);
  p1.drawText('Acme Neural Systems Report', { x: 54, y: 755, size: 9, font: regular, color: muted });

  p1.drawText('Distributed Neural Reading Architecture Overview', {
    x: 54,
    y: 710,
    size: 20,
    font: bold,
    color: dark,
  });

  p1.drawText('Section One: Multi-Column Band Ordering and Extraction', {
    x: 54,
    y: 672,
    size: 15,
    font: bold,
    color: dark,
  });

  // Left column (x = 54..~250)
  p1.drawText('LEFT_COL_START Left column explains', { x: 54, y: 632, size: 11, font: regular, color: dark });
  p1.drawText('how soft-hyphenated words like architec-', { x: 54, y: 614, size: 11, font: regular, color: dark });
  p1.drawText('ture rejoin cleanly when wrapped across', { x: 54, y: 596, size: 11, font: regular, color: dark });
  p1.drawText('adjacent prose lines [1] without keeping', { x: 54, y: 578, size: 11, font: regular, color: dark });
  p1.drawText('raw links https://example.org/pdf-spec.', { x: 54, y: 560, size: 11, font: regular, color: dark });
  p1.drawText('42', { x: 54, y: 528, size: 11, font: regular, color: dark });

  // Right column (x = 360..~558 -> >15% page width gutter)
  p1.drawText('RIGHT_COL_START Right column begins', { x: 360, y: 632, size: 11, font: regular, color: dark });
  p1.drawText('after the full left column finishes.', { x: 360, y: 614, size: 11, font: regular, color: dark });
  p1.drawText('Column Key Takeaways', { x: 360, y: 586, size: 15, font: bold, color: dark });
  p1.drawText('• First column bullet item.', { x: 360, y: 560, size: 11, font: regular, color: dark });
  p1.drawText('• Second column bullet item.', { x: 360, y: 542, size: 11, font: regular, color: dark });

  // Post-column spanning heading + paragraph
  p1.drawText('Full-Width Post-Column Synthesis and Architecture', {
    x: 54,
    y: 470,
    size: 15,
    font: bold,
    color: dark,
  });
  p1.drawText(
    'POST_COL_BODY This full-width concluding paragraph appears after both columns finish.',
    { x: 54, y: 444, size: 11, font: regular, color: dark },
  );

  p1.drawText('Page 1 of 3', { x: 54, y: 35, size: 9, font: regular, color: muted });
  p1.drawText('Confidential Draft', { x: 460, y: 35, size: 9, font: regular, color: muted });

  // Page 2: Repeating header/footer, standalone margin number "2" vs body number "99"
  const p2 = pdfDoc.addPage([pageWidth, pageHeight]);
  p2.drawText('Acme Neural Systems Report', { x: 54, y: 755, size: 9, font: regular, color: muted });
  p2.drawText('Performance Benchmarks', { x: 54, y: 670, size: 15, font: bold, color: dark });
  p2.drawText(
    'Latency improved across 2026 trials [2, 3] as reported at https://benchmark.example.com/run.',
    { x: 54, y: 640, size: 11, font: regular, color: dark },
  );
  p2.drawText('99', { x: 54, y: 550, size: 11, font: regular, color: dark });
  p2.drawText('2', { x: 295, y: 35, size: 9, font: regular, color: muted });
  p2.drawText('Confidential Draft', { x: 460, y: 35, size: 9, font: regular, color: muted });

  // Page 3: Numbered list and Page 3 of 3 footer
  const p3 = pdfDoc.addPage([pageWidth, pageHeight]);
  p3.drawText('Acme Neural Systems Report', { x: 54, y: 755, size: 9, font: regular, color: muted });
  p3.drawText('Implementation Checklist', { x: 54, y: 670, size: 15, font: bold, color: dark });
  p3.drawText('1. Verify multi-page extraction fidelity.', { x: 54, y: 640, size: 11, font: regular, color: dark });
  p3.drawText('2. Confirm spoken text excludes margin clutter.', { x: 54, y: 620, size: 11, font: regular, color: dark });
  p3.drawText('Page 3 of 3', { x: 54, y: 35, size: 9, font: regular, color: muted });
  p3.drawText('Confidential Draft', { x: 460, y: 35, size: 9, font: regular, color: muted });

  return pdfDoc.save();
}

export async function generateEmptyScannedPdf(): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.addPage([612, 792]);
  return pdfDoc.save();
}
